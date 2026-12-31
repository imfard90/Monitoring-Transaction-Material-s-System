'use server';

import { randomUUID } from 'node:crypto';
import { getSessionUser } from '@/lib/auth-server';
import { actionLogger } from '@/lib/logger';
import { redis } from '@/lib/redis';
import { releaseOwnedLock } from '@/lib/redis-lock';
import { bulkScrapeStockTeknisi } from '@/lib/services/bulk-stock-scraper';
import { getCronRunningStatus } from '@/lib/services/cron-guard';
import { dispatchWorkerJob, isWorkerActive } from '@/lib/workers/worker-client';

export interface BulkScrapeJobResult {
    success: number;
    failed: number;
    total: number;
    message?: string;
}

export type BulkScrapeJobStatus =
    | { status: 'running'; processed?: number; total?: number; message?: string }
    | { status: 'success'; data: BulkScrapeJobResult; message: string }
    | { status: 'error'; error: string }
    | { status: 'not_found' };

/**
 * Manual trigger bulk stock scraping (Non-staff only).
 * Runs asynchronously via Redis job queue & atomic lock, returns jobId immediately.
 */
export async function triggerManualStockScraping(
    warehouseId?: number
): Promise<{ success: true; jobId: string } | { success: false; error: string }> {
    // Guard against manual trigger if scheduled cron is active
    const activeCron = await getCronRunningStatus();
    if (activeCron) {
        return {
            success: false,
            error: `Scraping terjadwal (${activeCron.label}) sedang berjalan. Silakan tunggu hingga selesai sebelum memulai scraping manual.`,
        };
    }

    const LOCK_KEY = 'lock:bulk_stock_scrape';
    const LOCK_TTL = 3600; // 1 jam TTL

    try {
        const user = await getSessionUser();

        // Only non-staff can trigger manual scraping
        if (user.isStaff) {
            return {
                success: false,
                error: 'Akses ditolak. Hanya admin/supervisor yang dapat menjalankan scraping manual.',
            };
        }

        // Acquire active-job lock (atomic SET NX) storing jobId so worker releaseOwnedLock succeeds
        const jobId = `bulk_stock_scrape_${Date.now()}_${randomUUID().slice(0, 8)}`;
        const acquired = await redis.set(LOCK_KEY, jobId, 'EX', LOCK_TTL, 'NX');
        if (!acquired) {
            return {
                success: false,
                error: 'Scraping stok masal sedang berjalan di latar belakang. Coba lagi nanti.',
            };
        }

        actionLogger.info(`Manual bulk stock scraping job ${jobId} triggered by ${user.nik}`);

        try {
            // If standalone background worker is running, delegate execution to worker
            const workerActive = await isWorkerActive();
            if (workerActive) {
                await redis.set(
                    `job:${jobId}`,
                    JSON.stringify({
                        status: 'queued',
                        message: 'Job scraping stok teknisi masuk ke antrean worker...',
                    }),
                    'EX',
                    3600
                );
                const dispatched = await dispatchWorkerJob({
                    id: jobId,
                    type: 'scrape:bulk-stock',
                    warehouseId,
                    triggeredBy: user.nik,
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

            // Fallback: in-process background worker (e.g. during local development when worker isn't running)
            await redis.set(
                `job:${jobId}`,
                JSON.stringify({
                    status: 'running',
                    message: 'Memulai scraping seluruh teknisi...',
                }),
                'EX',
                3600
            );
            Promise.resolve().then(async () => {
                try {
                    const result = await bulkScrapeStockTeknisi({
                        warehouseId,
                        onProgress: async (prog) => {
                            await redis.set(
                                `job:${jobId}`,
                                JSON.stringify({
                                    status: 'running',
                                    processed: prog.processed,
                                    total: prog.total,
                                    message: `Memproses ${prog.processed}/${prog.total} teknisi (${prog.success} sukses, ${prog.failed} gagal)...`,
                                }),
                                'EX',
                                3600
                            );
                        },
                    });

                    await redis.set(
                        `job:${jobId}`,
                        JSON.stringify({
                            status: 'success',
                            data: result,
                            message: `Scraper selesai: ${result.total} teknisi diproses (${result.success} berhasil, ${result.failed} gagal)`,
                        }),
                        'EX',
                        3600
                    );
                } catch (error) {
                    actionLogger.error(
                        'Manual stock scraping background worker failed',
                        error instanceof Error ? error : new Error(String(error))
                    );
                    await redis.set(
                        `job:${jobId}`,
                        JSON.stringify({
                            status: 'error',
                            error: error instanceof Error ? error.message : 'Scraping masal gagal',
                        }),
                        'EX',
                        3600
                    );
                } finally {
                    await releaseOwnedLock(LOCK_KEY, jobId).catch(() => {});
                }
            });

            return {
                success: true,
                jobId,
            };
        } catch (setupError) {
            await Promise.allSettled([
                releaseOwnedLock(LOCK_KEY, jobId),
                redis.del(`job:${jobId}`),
            ]);
            throw setupError;
        }
    } catch (error) {
        actionLogger.error(
            'Failed to trigger manual stock scraping',
            error instanceof Error ? error : new Error(String(error))
        );
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Gagal memulai scraping',
        };
    }
}

/**
 * Check the status of a bulk stock scraping job.
 */
export async function checkBulkScrapingStatus(jobId: string): Promise<BulkScrapeJobStatus> {
    try {
        const user = await getSessionUser();
        if (!user || user.isStaff) {
            return { status: 'error', error: 'Akses ditolak' };
        }
        if (typeof jobId !== 'string' || !jobId.startsWith('bulk_stock_scrape_')) {
            return { status: 'not_found' };
        }

        const data = await redis.get(`job:${jobId}`);
        if (!data) return { status: 'not_found' };
        const parsed: unknown = JSON.parse(data);
        if (
            typeof parsed !== 'object' ||
            parsed === null ||
            Array.isArray(parsed) ||
            typeof (parsed as { status?: unknown }).status !== 'string'
        ) {
            return { status: 'error', error: 'Format status job tidak valid' };
        }
        return parsed as BulkScrapeJobStatus;
    } catch (error) {
        actionLogger.error(
            `Failed to check bulk scraping status for job ${jobId}`,
            error instanceof Error ? error : new Error(String(error))
        );
        return { status: 'error', error: 'Gagal memeriksa status job' };
    }
}
