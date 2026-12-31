'use server';

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-server';
import { db } from '@/lib/db/db';
import { scrapeReservation } from '@/lib/lensa-scraper/lensa-scraper';
import { actionLogger } from '@/lib/logger';
import { redis } from '@/lib/redis';
import { releaseOwnedLock } from '@/lib/redis-lock';
import type { ScraperAction } from '@/lib/repositories/scraper-log.repository';
import { getCronRunningStatus } from '@/lib/services/cron-guard';
import {
    executeWithLensaFallback,
    getWarehouseLensaCandidates,
} from '@/lib/services/lensa-credential-helper';
import {
    executeOutLensaScraping,
    type OutLensaScrapeOutcome,
    type ScrapedOutLensaDetailMaterial,
    type ScrapedOutLensaDetailResult,
    scrapeSingleOutLensaDetailService,
} from '@/lib/services/lensa-out-service';
import { withPromiseTimeout } from '@/lib/utils/promise-timeout';
import { findMatchingMasterWarehouse } from '@/lib/warehouse-helper';
import { dispatchWorkerJob, isWorkerActive } from '@/lib/workers/worker-client';

export type { ScrapedOutLensaDetailMaterial, ScrapedOutLensaDetailResult };

/**
 * Trigger internal scraping Out Lensa.
 * Kept internal to this module so unauthenticated clients cannot invoke it directly.
 */
async function internalTriggerScraping(
    perpage: number = 20,
    action: ScraperAction = 'system'
): Promise<OutLensaScrapeOutcome> {
    return executeOutLensaScraping(perpage, action);
}

/**
 * Trigger background scraping Out Lensa.
 * Dispatches to standalone worker if active, or runs in-process fallback.
 */
export async function triggerScraping(): Promise<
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

    const LOCK_KEY = 'lock:out_lensa_scrape';
    const LOCK_TTL = 1800; // 30 menit
    const jobId = `out_lensa_scrape_${Date.now()}_${randomUUID().slice(0, 8)}`;

    // Acquire active-job lock (atomic SET NX) untuk mencegah manual/cron overlap
    const acquired = await redis.set(LOCK_KEY, jobId, 'EX', LOCK_TTL, 'NX');
    if (!acquired) {
        return {
            success: false,
            error: 'Scrape sedang berjalan (manual/cron overlap). Coba lagi nanti.',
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
                type: 'scrape:out-lensa',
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
            JSON.stringify({ status: 'running', message: 'Scraping Out Lensa berjalan...' }),
            'EX',
            3600
        );
        Promise.resolve().then(async () => {
            try {
                const result = await withPromiseTimeout(
                    internalTriggerScraping(20, 'manual'),
                    20 * 60 * 1000,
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
                        JSON.stringify({ status: 'error', error: result.error }),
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
            '[triggerScraping] Gagal menyiapkan job Out Lensa setelah lock diakuisisi:',
            err instanceof Error ? err : new Error(String(err))
        );
        await Promise.allSettled([releaseOwnedLock(LOCK_KEY, jobId), redis.del(`job:${jobId}`)]);
        return { success: false, error: 'Gagal menyiapkan antrean scraping di server.' };
    }
}

/**
 * Scrape individual reservation details for Out Sap Form
 */
export async function scrapeReservationAction(id: string) {
    try {
        const sessionUser = await getSessionUser();
        if (sessionUser.isStaff && sessionUser.warehouseIds.length === 0) {
            return { error: 'Akses ditolak: Anda tidak memiliki penugasan gudang.' };
        }

        const cleanId = (id || '').trim();
        if (!cleanId) {
            return { error: 'Masukkan Request ID terlebih dahulu' };
        }

        // 1. Cek apakah reservasi sudah ada di database (out_lensa_ref_header & out_lensa_ref_list)
        const headerInDb = await db
            .selectFrom('inventory.out_lensa_ref_header as h')
            .selectAll()
            .where((eb) =>
                eb.or([
                    eb('h.reservation_id', '=', cleanId),
                    eb('h.reservation_id_sap', '=', cleanId),
                ])
            )
            .executeTakeFirst();

        let targetWhId: number | null = sessionUser.warehouseIds?.[0] || null;
        if (headerInDb?.nama_gudang) {
            const whs = await db
                .selectFrom('inventory.mas_wh')
                .select(['id', 'name', 'pic_1', 'pic_2'])
                .execute();
            const matched = findMatchingMasterWarehouse(headerInDb.nama_gudang, whs);
            if (matched) {
                if (sessionUser.isStaff && !sessionUser.warehouseIds.includes(matched.id)) {
                    return {
                        error: `Request ID ${cleanId} terdaftar untuk gudang "${headerInDb.nama_gudang}", tidak sesuai dengan gudang penugasan Anda.`,
                    };
                }
                targetWhId = matched.id;
            }
        }

        if (headerInDb) {
            const detailRows = await db
                .selectFrom('inventory.out_lensa_ref_list')
                .selectAll()
                .where('header_id', '=', headerInDb.id)
                .execute();

            if (detailRows.length > 0) {
                return {
                    listData: {
                        data: [
                            {
                                reservation_id_sap: headerInDb.reservation_id_sap || '',
                                gi_number: headerInDb.gi_number || '',
                                nama_gudang: headerInDb.nama_gudang || '',
                            },
                        ],
                    },
                    detailContent: {
                        headerInfo: {
                            nikPemakai: headerInDb.nik_pemakai || '',
                        },
                        materials: detailRows.map((d) => ({
                            'ID MATERIAL': d.material_id || '',
                            'QTY ACCEPTED': String(d.qty_approve || 0),
                        })),
                    },
                };
            }
        }

        // 2. Resolusi kandidat kredensial Lensa: PIC 1 -> fallback PIC 2 -> user -> system
        const userId = sessionUser.userId;
        const nik = sessionUser.nik;

        const candidates = await getWarehouseLensaCandidates({
            warehouseId: targetWhId,
            warehouseName: headerInDb?.nama_gudang,
            sessionNik: nik,
            userId,
        });

        if (candidates.length === 0) {
            return {
                error: 'Akun Lensa tidak ditemukan. Silakan hubungkan akun Lensa pada profil PIC 1 atau PIC 2 gudang tersebut.',
            };
        }

        const result = await executeWithLensaFallback(
            candidates,
            async (creds) => {
                return scrapeReservation(cleanId, creds.username, creds.password);
            },
            'Form Out SAP'
        );

        return result;
    } catch (error: unknown) {
        return { error: error instanceof Error ? error.message : 'Terjadi kesalahan sistem' };
    }
}

/**
 * Scrape single Out Lensa detail on demand
 */
export async function scrapeSingleOutLensaDetail(reservationIdInput: string): Promise<{
    success: boolean;
    data?: ScrapedOutLensaDetailResult;
    error?: string;
}> {
    const parsed = z
        .string()
        .trim()
        .min(1, 'Reservation ID wajib diisi')
        .safeParse(reservationIdInput);
    if (!parsed.success) {
        return {
            success: false,
            error: parsed.error.issues[0]?.message ?? 'ID tidak valid',
        };
    }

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
            error: 'Hanya non-staff yang dapat melakukan scraping detail Out Lensa langsung',
        };
    }

    return scrapeSingleOutLensaDetailService(parsed.data, sessionUser.nik);
}
