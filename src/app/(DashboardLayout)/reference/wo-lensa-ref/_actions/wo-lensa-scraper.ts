'use server';

import { randomUUID } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-server';
import { actionLogger } from '@/lib/logger';
import { redis } from '@/lib/redis';
import { releaseOwnedLock } from '@/lib/redis-lock';
import type { ScraperAction } from '@/lib/repositories/scraper-log.repository';
import { getCronRunningStatus } from '@/lib/services/cron-guard';
import {
    executeWOLensaScraping,
    type ScrapedWODetailMaterial,
    type ScrapedWODetailResult,
    scrapeSingleWODetailService,
    type WOLensaScrapeOutcome,
} from '@/lib/services/lensa-wo-service';
import { withPromiseTimeout } from '@/lib/utils/promise-timeout';
import {
    type ActiveScraperJobInfo,
    type ActiveScraperJobLookupResult,
    getActiveScraperJobState,
} from '@/lib/workers/active-scraper-job';
import { dispatchWorkerJob, isWorkerActive } from '@/lib/workers/worker-client';

export type {
    ActiveScraperJobInfo,
    ActiveScraperJobLookupResult,
    ScrapedWODetailMaterial,
    ScrapedWODetailResult,
};

/**
 * Trigger internal scraping WO Lensa.
 * Kept internal to this module so unauthenticated clients cannot invoke it directly.
 */
async function internalTriggerWOScraping(
    perpage?: number,
    fullLoop: boolean = false,
    action: ScraperAction = 'system'
): Promise<WOLensaScrapeOutcome> {
    return executeWOLensaScraping(perpage, fullLoop, action);
}

/**
 * Trigger background scraping WO Lensa.
 * Dispatches to standalone worker if active, or runs in-process fallback.
 */
export async function triggerWOScraping(): Promise<
    { success: true; jobId: string } | { success: false; error: string }
> {
    // Otorisasi server action (AGENTS.md §1.1)
    let sessionUser: Awaited<ReturnType<typeof getSessionUser>> | null = null;
    try {
        sessionUser = await getSessionUser();
    } catch {
        return {
            success: false,
            error: 'Sesi kedaluwarsa. Silakan login kembali.',
        };
    }
    if (!sessionUser) {
        return {
            success: false,
            error: 'Sesi kedaluwarsa. Silakan login kembali.',
        };
    }
    if (sessionUser.isStaff) {
        return {
            success: false,
            error: 'Akses ditolak: Hanya Admin atau Pengelola yang dapat memicu scraping massal.',
        };
    }

    // Guard against manual trigger if scheduled cron is active
    const activeCron = await getCronRunningStatus();
    if (activeCron) {
        return {
            success: false,
            error: `Scraping terjadwal (${activeCron.label}) sedang berjalan. Silakan tunggu hingga selesai sebelum memulai scraping manual.`,
        };
    }

    const LOCK_KEY = 'lock:wo_lensa_scrape';
    const LOCK_TTL = 1800; // 30 menit
    const jobId = `wo_lensa_scrape_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const acquired = await redis.set(LOCK_KEY, jobId, 'EX', LOCK_TTL, 'NX');
    if (!acquired) {
        return {
            success: false,
            error: 'Scrape WO Lensa sedang berjalan (manual/cron overlap). Coba lagi nanti.',
        };
    }

    try {
        // If standalone background worker is running, delegate execution to worker
        const workerActive = await isWorkerActive();
        if (workerActive) {
            await redis.set(
                `job:${jobId}`,
                JSON.stringify({
                    status: 'queued',
                    message: 'Job scraping masuk ke antrean worker...',
                }),
                'EX',
                3600
            );
            const dispatched = await dispatchWorkerJob({
                id: jobId,
                type: 'scrape:wo-lensa',
                fullLoop: true,
                createdAt: Date.now(),
            });
            if (!dispatched) {
                await Promise.allSettled([
                    releaseOwnedLock(LOCK_KEY, jobId),
                    redis.del(`job:${jobId}`),
                ]);
                return { success: false, error: 'Gagal mendispatch job ke background worker.' };
            }
            return { success: true, jobId };
        }

        // Fallback: in-process background worker
        await redis.set(
            `job:${jobId}`,
            JSON.stringify({ status: 'running', message: 'Scraping WO Lensa berjalan...' }),
            'EX',
            3600
        );
        Promise.resolve().then(async () => {
            try {
                const result = await withPromiseTimeout(
                    internalTriggerWOScraping(undefined, true, 'manual'),
                    25 * 60 * 1000,
                    `in-process:${jobId}`
                );
                if (result.success) {
                    await redis.set(
                        `job:${jobId}`,
                        JSON.stringify({ status: 'success', data: result }),
                        'EX',
                        3600
                    );
                } else {
                    await redis.set(
                        `job:${jobId}`,
                        JSON.stringify({ status: 'error', error: result.message }),
                        'EX',
                        3600
                    );
                }
            } catch (error: unknown) {
                await redis.set(
                    `job:${jobId}`,
                    JSON.stringify({
                        status: 'error',
                        error: error instanceof Error ? error.message : 'Unknown error',
                    }),
                    'EX',
                    3600
                );
            } finally {
                await releaseOwnedLock(LOCK_KEY, jobId).catch(() => {});
            }
        });

        return { success: true, jobId };
    } catch (err) {
        actionLogger.error(
            '[triggerWOScraping] Gagal menyiapkan job WO Lensa setelah lock diakuisisi:',
            err instanceof Error ? err : new Error(String(err))
        );
        await Promise.allSettled([releaseOwnedLock(LOCK_KEY, jobId), redis.del(`job:${jobId}`)]);
        return { success: false, error: 'Gagal menyiapkan antrean scraping di server.' };
    }
}

/**
 * Check WO scraping job status
 */
export async function checkWOScrapingStatus(jobId: string) {
    let user: Awaited<ReturnType<typeof getSessionUser>> | null = null;
    try {
        user = await getSessionUser();
    } catch {
        return { status: 'unauthorized' };
    }
    if (!user || user.isStaff) return { status: 'unauthorized' };
    if (typeof jobId !== 'string' || !jobId.startsWith('wo_lensa_scrape_')) {
        return { status: 'not_found' };
    }

    const data = await redis.get(`job:${jobId}`);
    if (!data) return { status: 'not_found' };

    try {
        const parsed: unknown = JSON.parse(data);
        if (
            typeof parsed !== 'object' ||
            parsed === null ||
            Array.isArray(parsed) ||
            typeof (parsed as { status?: unknown }).status !== 'string'
        ) {
            return { status: 'error', error: 'Format status job di server tidak valid.' };
        }
        const payload = parsed as {
            status: string;
            data?: Record<string, unknown>;
            error?: string;
            message?: string;
        };
        if (payload.status === 'success') {
            revalidatePath('/reference/wo-lensa-ref');
            revalidatePath('/form/rekon-lensa');
        }
        return payload;
    } catch {
        return { status: 'error', error: 'Format status job di server tidak valid.' };
    }
}

/**
 * Check active manual or scheduled WO Lensa scraping job for resume on mount/refresh.
 */
export async function getActiveWOScrapingJob(): Promise<ActiveScraperJobLookupResult> {
    let user: Awaited<ReturnType<typeof getSessionUser>> | null = null;
    try {
        user = await getSessionUser();
    } catch {
        return { status: 'unauthorized' };
    }
    if (!user || user.isStaff) return { status: 'unauthorized' };

    const job = await getActiveScraperJobState({
        lockKey: 'lock:wo_lensa_scrape',
        jobPrefix: 'wo_lensa_scrape_',
        // worker sets 'out_lensa' for combined scheduled Out+WO scrape cycle
        cronTypes: ['out_lensa', 'wo_lensa', 'wo_lensa_nightly'],
    });

    return job ? { status: 'active', job } : { status: 'idle' };
}

/**
 * Scrape single WO detail on demand
 */
export async function scrapeSingleWODetail(idOrWoInput: string): Promise<{
    success: boolean;
    data?: ScrapedWODetailResult;
    error?: string;
}> {
    try {
        const parsed = z
            .string()
            .trim()
            .min(1, 'Pemakaian ID atau Nomor WO wajib diisi')
            .safeParse(idOrWoInput);
        if (!parsed.success) {
            return {
                success: false,
                error: parsed.error.issues[0]?.message ?? 'ID tidak valid',
            };
        }

        const input = parsed.data;

        // Otorisasi server action (AGENTS.md §1.1)
        const sessionUser = await getSessionUser();
        if (!sessionUser) {
            return {
                success: false,
                error: 'Sesi kedaluwarsa. Silakan login kembali.',
            };
        }
        if (sessionUser.isStaff) {
            return {
                success: false,
                error: 'Hanya non-staff yang dapat melakukan scraping detail WO Lensa langsung',
            };
        }

        return scrapeSingleWODetailService(input, sessionUser.nik);
    } catch (error: unknown) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Terjadi kesalahan sistem',
        };
    }
}
