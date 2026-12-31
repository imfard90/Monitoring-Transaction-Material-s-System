/**
 * Nightly deep-sweep WO Lensa scraper (02:00 WIB).
 *
 * - Loops over every active technician NIK per warehouse.
 * - Runs the 5 SO warehouses in parallel.
 * - Each NIK gets up to 3 retries on Lensa network/server failures.
 * - Tolerates irregular WO number formats (1-xxxx, LPxxxx, ...).
 */
import crypto from 'node:crypto';
import { db } from '@/lib/db/db';
import {
    isRejectedWONumber,
    type RejectedWOLensaItem,
    scrapeWOLensaHeadersByNik,
} from '@/lib/lensa-scraper/lensa-scraper';
import { actionLogger } from '@/lib/logger';
import { lensaEltRepository } from '@/lib/repositories/lensa-elt.repository';
import {
    type ScraperAction,
    scraperLogRepository,
} from '@/lib/repositories/scraper-log.repository';
import { checkWinSyncBridgeHealth } from '@/lib/workers/win-sync-bridge-client';
import {
    executeWithLensaFallback,
    getActiveWarehousesWithLensaCandidates,
} from '../lensa-credential-helper';
import { asyncPool } from '../lensa-crypto';
import { processRejectedWOLensaItems } from './rollback-service';
import {
    getExistingCompletedWOPemakaianIds,
    syncMissingWOGiNumbers,
    syncMissingWOLensaDetails,
} from './sync-service';
import type { WOLensaScrapeOutcome } from './types';

/**
 * Nightly Deep Sweep Scraper untuk WO Lensa Ref Header & Detail (Pukul 02:00 WIB).
 * - Melakukan loop berdasarkan NIK seluruh teknisi aktif per gudang
 * - Berjalan paralel pada 5 instance gudang SO (Karangpilang, Gresik, Lamongan, Bojonegoro, Tuban)
 * - Masing-masing NIK memiliki batas retry 3x jika terjadi kegagalan jaringan/server Lensa
 * - Mengakomodasi nomor WO yang formatnya tidak beraturan (1-xxxx, LPxxxx, dll)
 * - Menyimpan header baru dan menyinkronkan detail yang belum lengkap
 */
export async function executeNightlyWOLensaScrapingByNik(
    action: ScraperAction = 'system',
    options?: { signal?: AbortSignal }
): Promise<WOLensaScrapeOutcome> {
    const signal = options?.signal;
    const assertNotAborted = () => {
        if (signal?.aborted) {
            throw new Error('Sweep malam dibatalkan karena melewati batas waktu worker.');
        }
    };
    try {
        assertNotAborted();
        actionLogger.info(
            '[WO-NIGHTLY] Memulai Nightly Deep Sweep WO Lensa berdasarkan NIK teknisi...'
        );

        // 1. Ambil task gudang operasional SO (id 1..5) beserta kandidat Lensa
        const rawWhTasks = await getActiveWarehousesWithLensaCandidates({
            warehouseIds: [1, 2, 3, 4, 5],
        });

        // 2. Ambil NIK seluruh teknisi aktif per gudang dalam urutan deterministik (`nik ASC`)
        const activeTechs = await db
            .selectFrom('hr.technicians')
            .select(['nik', 'wh_id'])
            .where('is_active', '=', true)
            .where('wh_id', 'is not', null)
            .orderBy('nik', 'asc')
            .execute();

        const techNiksByWhId = new Map<number, string[]>();
        for (const t of activeTechs) {
            if (!t.wh_id || !t.nik) continue;
            const cleanNik = t.nik.trim();
            if (!cleanNik) continue;
            const list = techNiksByWhId.get(t.wh_id) || [];
            if (!list.includes(cleanNik)) {
                list.push(cleanNik);
            }
            techNiksByWhId.set(t.wh_id, list);
        }

        // 3. Ambil daftar existing pemakaian_id non-rejected yang sudah memiliki gi_number (batas 10.000)
        // Header dengan gi_number masih kosong tetap ikut ter-scrape agar GI terbaru ikut ter-update
        const existingPemakaianIds = await getExistingCompletedWOPemakaianIds();

        // 4. Susun task per gudang dengan daftar teknisi aktif
        const whTasks = rawWhTasks
            .map((task) => {
                const niks = techNiksByWhId.get(task.warehouseId) || [];
                if (niks.length === 0) {
                    actionLogger.warn(
                        `[WO-NIGHTLY][${task.warehouseName}] Dilewati: Tidak ada teknisi aktif terdaftar.`
                    );
                    return null;
                }
                return {
                    ...task,
                    niks,
                };
            })
            .filter((t): t is NonNullable<typeof t> => t !== null);

        if (whTasks.length === 0) {
            return {
                success: false,
                message:
                    'Tidak ada gudang dengan PIC Lensa dan teknisi aktif untuk scraping malam.',
            };
        }

        const hubHealth = await checkWinSyncBridgeHealth();
        const hubOnline = hubHealth.online;
        const warehousePoolSize = hubOnline ? 2 : 3;
        const executionSourceLabel = hubOnline
            ? 'windows-hub'
            : hubHealth.configured
              ? 'playwright-failback'
              : 'playwright';

        actionLogger.info(
            `[WO-NIGHTLY] Menjalankan sweep ${whTasks.length} gudang (pool=${warehousePoolSize}, mode=${executionSourceLabel}) untuk total ${activeTechs.length} teknisi aktif...`
        );

        // 5. Jalankan scraping gudang dengan pool terkontrol (2 saat Windows Hub aktif agar selaras Semaphore(2))
        const allRejectedHeaders: RejectedWOLensaItem[] = [];
        let succeededWarehouses = 0;
        const failedWarehouses: string[] = [];
        const headerResults = await asyncPool(warehousePoolSize, whTasks, async (task) => {
            if (signal?.aborted) {
                return [];
            }
            try {
                actionLogger.info(
                    `[WO-NIGHTLY][${task.warehouseName}] Memulai sweep (${task.niks.length} teknisi)...`
                );
                const result = await executeWithLensaFallback(
                    task.candidates,
                    async (creds) => {
                        assertNotAborted();
                        const taskRejected: RejectedWOLensaItem[] = [];
                        const newHeaders = await scrapeWOLensaHeadersByNik(
                            task.niks,
                            existingPemakaianIds,
                            creds.username,
                            creds.password,
                            100,
                            3,
                            taskRejected,
                            signal
                        );
                        if (taskRejected.length > 0) {
                            allRejectedHeaders.push(...taskRejected);
                        }
                        actionLogger.info(
                            `[WO-NIGHTLY][${task.warehouseName}] Selesai PIC ${creds.username} → ${newHeaders.length} headers ditemukan.`
                        );
                        return newHeaders;
                    },
                    `WO-NIGHTLY[${task.warehouseName}]`
                );
                succeededWarehouses++;
                return result;
            } catch (e: unknown) {
                if (signal?.aborted) {
                    throw e;
                }
                failedWarehouses.push(task.warehouseName);
                actionLogger.error(
                    `[WO-NIGHTLY][${task.warehouseName}] Seluruh PIC gagal: ${
                        e instanceof Error ? e.message : e
                    }`
                );
                return [];
            }
        });

        assertNotAborted();

        if (succeededWarehouses === 0) {
            throw new Error(
                `Seluruh gudang (${whTasks.length}) gagal pada Sweep Malam WO Lensa (${executionSourceLabel}).`
            );
        }

        // 6. Rollback & bersihkan data lokal jika ada pemakaian_id yang berubah REJECTED di Lensa
        if (allRejectedHeaders.length > 0) {
            assertNotAborted();
            actionLogger.info(
                `[WO-NIGHTLY] Memproses ${allRejectedHeaders.length} WO berstatus REJECTED yang terdeteksi dari Lensa...`
            );
            await processRejectedWOLensaItems(allRejectedHeaders, 'nightly-service');
        }

        const allNewHeaders = headerResults.flat();
        const filteredHeaders = allNewHeaders.filter((h) => !isRejectedWONumber(h.wo_number));

        const uniqueHeadersMap = new Map<string, (typeof filteredHeaders)[number]>();
        for (const h of filteredHeaders) {
            uniqueHeadersMap.set(String(h.pemakaian_id), h);
        }
        const deduplicatedHeaders = Array.from(uniqueHeadersMap.values());

        // 7. Simpan / Perbarui header ke database via Database-Centric ELT (ADR-007)
        let totalInserted = 0;
        if (deduplicatedHeaders.length > 0) {
            assertNotAborted();
            const batchId = crypto.randomUUID();
            await lensaEltRepository.insertWOLensaStagingBatch(
                batchId,
                deduplicatedHeaders,
                action
            );
            const { processedCount, errorCount } =
                await lensaEltRepository.processWOLensaStaging(batchId);
            if (errorCount > 0) {
                throw new Error(
                    `SP ELT Nightly WO Lensa gagal memproses batch ${batchId} (errorCount=${errorCount})`
                );
            }
            totalInserted += processedCount;
        }

        assertNotAborted();

        // 8. Sinkronisasi detail material untuk header yang belum memiliki detail (refresh status Hub pasca-sweep)
        const postSweepHubOnline = (await checkWinSyncBridgeHealth()).online;
        const syncedDetailsCount = await syncMissingWOLensaDetails({
            hubOnline: postSweepHubOnline,
        });
        actionLogger.info(
            `[WO-NIGHTLY] Sinkronisasi detail selesai: ${syncedDetailsCount} baris material tersimpan.`
        );

        assertNotAborted();

        // 9. Backfill metadata header (gi_number) untuk WO lama yang gi_number-nya masih kosong
        const syncedGiCount = await syncMissingWOGiNumbers({
            limit: 250,
            action,
            hubOnline: postSweepHubOnline,
        }).catch((err) => {
            actionLogger.warn('[WO-NIGHTLY] Gagal menjalankan syncMissingWOGiNumbers:', {
                error: err instanceof Error ? err.message : String(err),
            });
            return 0;
        });

        const totalSynced = totalInserted + syncedGiCount;
        const accountSuffix = `${succeededWarehouses}/${whTasks.length} akun, ${executionSourceLabel}${
            failedWarehouses.length > 0 ? `, gagal: ${failedWarehouses.join(', ')}` : ''
        }`;
        const resumeResult =
            totalSynced > 0
                ? `Sukses ${totalInserted} data WO baru${syncedGiCount > 0 ? `, ${syncedGiCount} GI diperbarui` : ''} (Sweep Malam NIK) (${accountSuffix})`
                : `Selesai: Tidak ada data WO baru (Sweep Malam NIK) (${accountSuffix})`;

        await scraperLogRepository
            .insertLog({
                scraper_type: 'wo_lensa',
                action,
                resume_result: resumeResult,
            })
            .catch((err) => {
                actionLogger.warn('[WO-NIGHTLY] Gagal mencatat scraper_cronjob_log:', err);
            });

        return {
            success: true,
            message: `Nightly sweep selesai. ${totalInserted} data WO Lensa baru berhasil disimpan${syncedGiCount > 0 ? ` dan ${syncedGiCount} GI diperbarui` : ''}.`,
            newCount: totalSynced,
        };
    } catch (error: unknown) {
        actionLogger.error(
            'Nightly WO NIK scraping error:',
            error instanceof Error ? error : new Error(String(error))
        );
        const errMsg =
            error instanceof Error
                ? error.message
                : 'Terjadi kesalahan saat nightly sweep WO Lensa.';
        await scraperLogRepository
            .insertLog({
                scraper_type: 'wo_lensa',
                action,
                resume_result: `Gagal: ${errMsg} (Sweep Malam NIK)`,
            })
            .catch((err) => {
                actionLogger.warn('[WO-NIGHTLY] Gagal mencatat scraper_cronjob_log:', err);
            });
        return {
            success: false,
            message: errMsg,
        };
    }
}
