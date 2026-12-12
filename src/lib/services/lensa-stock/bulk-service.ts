/**
 * Bulk Stock Scraper Service (Architecture Option B)
 *
 * Pola Eksekusi:
 * - 1 Instance BrowserContext per 1 Gudang (Akun Lensa PIC masing-masing, bebas bentrok sesi).
 * - Multi-Gudang berjalan Paralel (Promise.all).
 * - Di dalam 1 Gudang: Micro-pool (2 tab paralel) memproses 10 NIK secara bergantian.
 * - Login dilakukan 1 kali per context gudang, tab di-reuse tanpa overhead context startup.
 */

import { sql } from 'kysely';
import type { BrowserContext } from 'playwright';
import { db } from '@/lib/db/db';
import {
    runIntechBatchWithWinFallback,
    scrapeStockTeknisiOnPage,
    setupContext,
    type StockTeknisiLensa,
} from '@/lib/lensa-scraper/lensa-scraper';
import { actionLogger } from '@/lib/logger';
import { redis } from '@/lib/redis';
import {
    getWarehouseLensaCandidates,
    type LensaCredentialCandidate,
} from '../lensa-credential-helper';

export interface ScrapingResult {
    nik: string;
    status: 'success' | 'failed';
    error?: string;
    warehouseId?: number;
    warehouseName?: string;
}

export interface WarehouseScrapeSummary {
    warehouseId: number;
    warehouseName: string;
    total: number;
    success: number;
    failed: number;
}

export interface BulkScrapingOptions {
    /** Target warehouse ID jika ingin scrape 1 gudang saja (opsional, default: seluruh gudang) */
    warehouseId?: number;
    /** Jumlah NIK per batch per putaran di setiap gudang (default: 10, total ~50 teknisi simultan lintas 5 gudang) */
    chunkSizePerWarehouse?: number;
    /** Concurrency tab worker di dalam satu gudang (default: 2, Opsi B) */
    concurrencyPerWarehouse?: number;
    /** Legacy parameter: total batch size (jika ditentukan, dipetakan ke chunkSizePerWarehouse) */
    batchSize?: number;
    offset?: number;
    /** Progress callback untuk real-time status reporting */
    onProgress?: (progress: {
        total: number;
        processed: number;
        success: number;
        failed: number;
        warehouseName?: string;
    }) => Promise<void> | void;
}

export interface BulkScrapingResult {
    total: number;
    success: number;
    failed: number;
    details: ScrapingResult[];
    byWarehouse?: WarehouseScrapeSummary[];
}

/**
 * Concurrency Limiter Pool (Async Pool)
 */
async function asyncPool<T, R>(
    poolLimit: number,
    array: T[],
    iteratorFn: (item: T) => Promise<R>
): Promise<R[]> {
    const ret: Promise<R>[] = [];
    const executing: Promise<void>[] = [];
    for (const item of array) {
        const p = Promise.resolve().then(() => iteratorFn(item));
        ret.push(p);

        if (poolLimit <= array.length) {
            const e: Promise<void> = p.then(() => {
                executing.splice(executing.indexOf(e), 1);
            });
            executing.push(e);
            if (executing.length >= poolLimit) {
                await Promise.race(executing);
            }
        }
    }
    return Promise.all(ret);
}

interface WarehouseWorkerParam {
    warehouseId: number;
    warehouseName: string;
    candidates: LensaCredentialCandidate[];
    technicians: Array<{ nik: string; name: string }>;
    concurrency: number;
    chunkSize: number;
    onChunkComplete?: (chunkResults: ScrapingResult[], whName: string) => Promise<void> | void;
}

async function saveTechnicianIntechCache(params: {
    nik: string;
    status: 'success' | 'failed';
    errorMessage: string | null;
    materials: StockTeknisiLensa['materials'];
}) {
    await db
        .updateTable('hr.technicians')
        .set({
            ref_intech_lensa: sql`${JSON.stringify({
                status: params.status,
                scraped_at: new Date().toISOString(),
                error_message: params.errorMessage,
                materials: params.materials,
            })}::jsonb`,
        })
        .where('nik', '=', params.nik)
        .execute();
}

/**
 * Worker untuk 1 gudang:
 * - Primary: Windows Sync Hub menjalankan seluruh NIK gudang paralel (AIMD >10, <=50% RAM).
 * - Failback otomatis: Playwright BrowserContext PIC gudang + micro-pool tab.
 */
async function scrapeWarehouseWorker(param: WarehouseWorkerParam): Promise<ScrapingResult[]> {
    const {
        warehouseId,
        warehouseName,
        candidates,
        technicians,
        concurrency,
        chunkSize,
        onChunkComplete,
    } = param;

    actionLogger.info(
        `[BulkScrape] Memulai worker gudang ${warehouseName} (id=${warehouseId}) untuk total ${technicians.length} teknisi (chunk: ${chunkSize} per putaran)`
    );

    return runIntechBatchWithWinFallback(
        {
            warehouseName,
            candidates,
            niks: technicians.map((t) => t.nik),
            onWinSuccess: async (winResults, usedUsername) => {
                actionLogger.info(
                    `[BulkScrape][${warehouseName}] Berhasil via Windows Hub (${usedUsername || 'PIC'}, total=${winResults.length} teknisi)`
                );
                const byNik = new Map(winResults.map((r) => [r.nik, r]));
                const mapped: ScrapingResult[] = [];
                for (const tech of technicians) {
                    const row = byNik.get(tech.nik);
                    if (row?.success) {
                        await saveTechnicianIntechCache({
                            nik: tech.nik,
                            status: 'success',
                            errorMessage: null,
                            materials: row.materials ?? [],
                        });
                        mapped.push({
                            nik: tech.nik,
                            status: 'success',
                            warehouseId,
                            warehouseName,
                        });
                    } else {
                        const errMsg = row?.error || 'Data stok tidak ditemukan di Lensa';
                        await saveTechnicianIntechCache({
                            nik: tech.nik,
                            status: 'failed',
                            errorMessage: errMsg,
                            materials: [],
                        });
                        mapped.push({
                            nik: tech.nik,
                            status: 'failed',
                            error: errMsg,
                            warehouseId,
                            warehouseName,
                        });
                    }
                }
                for (let i = 0; i < mapped.length; i += chunkSize) {
                    if (onChunkComplete) {
                        try {
                            await onChunkComplete(mapped.slice(i, i + chunkSize), warehouseName);
                        } catch {
                            // Jangan gagalkan worker jika callback pelaporan error
                        }
                    }
                }
                return mapped;
            },
        },
        () => scrapeWarehouseWorkerPlaywright(param)
    );
}

async function scrapeWarehouseWorkerPlaywright(
    param: WarehouseWorkerParam
): Promise<ScrapingResult[]> {
    const {
        warehouseId,
        warehouseName,
        candidates,
        technicians,
        concurrency,
        chunkSize,
        onChunkComplete,
    } = param;

    let activeCreds: LensaCredentialCandidate | null = null;
    let context: BrowserContext | null = null;
    let performLogin: ((targetPage?: any) => Promise<void>) | null = null;
    let sessionKey: string | null = null;

    for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
        const creds = candidates[cIdx];
        try {
            const setup = await setupContext(creds.username, creds.password);
            context = setup.context;
            const authPage = setup.page;
            performLogin = setup.performLogin;
            sessionKey = setup.sessionKey;

            if (authPage.url().includes('login')) {
                await performLogin(authPage);
            }
            await authPage.close().catch(() => {});
            activeCreds = creds;
            actionLogger.info(
                `[BulkScrape][${warehouseName}] Berhasil login Lensa via ${creds.source.toUpperCase()} (${creds.username})`
            );
            break;
        } catch (setupErr) {
            if (context) {
                await context.close().catch(() => {});
                context = null;
            }
            const isLast = cIdx === candidates.length - 1;
            actionLogger.warn(
                `[BulkScrape][${warehouseName}] Gagal login via ${creds.source.toUpperCase()} (${creds.username}): ${setupErr instanceof Error ? setupErr.message : String(setupErr)}${isLast ? '' : ' — mencoba fallback ke kandidat berikutnya'}`
            );
        }
    }

    if (!activeCreds || !context || !performLogin || !sessionKey) {
        const errorMsg = 'Seluruh akun Lensa (PIC 1 & PIC 2) gagal login ke sistem Lensa';
        for (const tech of technicians) {
            await db
                .updateTable('hr.technicians')
                .set({
                    ref_intech_lensa: sql`${JSON.stringify({
                        status: 'failed',
                        scraped_at: new Date().toISOString(),
                        error_message: errorMsg,
                        materials: [],
                    })}::jsonb`,
                })
                .where('nik', '=', tech.nik)
                .execute();
        }

        return technicians.map((tech) => ({
            nik: tech.nik,
            status: 'failed' as const,
            error: errorMsg,
            warehouseId,
            warehouseName,
        }));
    }

    try {
        const allResults: ScrapingResult[] = [];

        // Loop per-chunk (10 teknisi per putaran) sampai SEMUA teknisi di gudang ini selesai
        for (let i = 0; i < technicians.length; i += chunkSize) {
            const currentChunk = technicians.slice(i, i + chunkSize);
            actionLogger.info(
                `[BulkScrape] Gudang ${warehouseName}: Memproses batch ${Math.floor(i / chunkSize) + 1} (${currentChunk.length} teknisi, antrean ${i + 1}-${i + currentChunk.length}/${technicians.length})`
            );

            // Micro-pool concurrency di dalam context gudang (default 2 tab)
            const chunkResults = await asyncPool(concurrency, currentChunk, async (tech) => {
                if (!context) {
                    return {
                        nik: tech.nik,
                        status: 'failed' as const,
                        error: 'Browser context tidak tersedia',
                        warehouseId,
                        warehouseName,
                    };
                }

                const page = await context.newPage();
                let lastError: Error | null = null;

                for (let attempt = 1; attempt <= 2; attempt++) {
                    try {
                        const scraped = await scrapeStockTeknisiOnPage(page, tech.nik);

                        // Simpan sukses ke DB
                        await db
                            .updateTable('hr.technicians')
                            .set({
                                ref_intech_lensa: sql`${JSON.stringify({
                                    status: 'success',
                                    scraped_at: new Date().toISOString(),
                                    error_message: null,
                                    materials: scraped.materials,
                                })}::jsonb`,
                            })
                            .where('nik', '=', tech.nik)
                            .execute();

                        actionLogger.info(
                            `[BulkScrape] Sukses NIK ${tech.nik} (${warehouseName}) - attempt ${attempt}`
                        );
                        await page.close().catch(() => {});
                        return {
                            nik: tech.nik,
                            status: 'success' as const,
                            warehouseId,
                            warehouseName,
                        };
                    } catch (err) {
                        lastError = err instanceof Error ? err : new Error(String(err));
                        actionLogger.warn(
                            `[BulkScrape] Gagal NIK ${tech.nik} (${warehouseName}) attempt ${attempt}/2: ${lastError.message}`
                        );

                        if (attempt < 2) {
                            // Jika sesi login terputus saat bernavigasi
                            if (page.url().includes('login')) {
                                await redis.del(sessionKey);
                                await performLogin(page);
                            }
                            await new Promise((resolve) => setTimeout(resolve, 1000));
                        }
                    }
                }

                await page.close().catch(() => {});

                const errorMsg = lastError?.message || 'Scrape gagal';
                // Simpan status gagal ke DB
                await db
                    .updateTable('hr.technicians')
                    .set({
                        ref_intech_lensa: sql`${JSON.stringify({
                            status: 'failed',
                            scraped_at: new Date().toISOString(),
                            error_message: errorMsg,
                            materials: [],
                        })}::jsonb`,
                    })
                    .where('nik', '=', tech.nik)
                    .execute();

                return {
                    nik: tech.nik,
                    status: 'failed' as const,
                    error: errorMsg,
                    warehouseId,
                    warehouseName,
                };
            });

            allResults.push(...chunkResults);

            if (onChunkComplete) {
                try {
                    await onChunkComplete(chunkResults, warehouseName);
                } catch (_cbErr) {
                    // Jangan gagalkan worker jika callback pelaporan error
                }
            }
        }

        return allResults;
    } catch (err) {
        actionLogger.error(
            `[BulkScrape] Fatal error context gudang ${warehouseName}:`,
            err instanceof Error ? err : new Error(String(err))
        );

        const errorMsg = err instanceof Error ? err.message : 'Koneksi akun gudang gagal';
        // Simpan status gagal untuk semua teknisi di gudang ini
        for (const tech of technicians) {
            await db
                .updateTable('hr.technicians')
                .set({
                    ref_intech_lensa: sql`${JSON.stringify({
                        status: 'failed',
                        scraped_at: new Date().toISOString(),
                        error_message: errorMsg,
                        materials: [],
                    })}::jsonb`,
                })
                .where('nik', '=', tech.nik)
                .execute();
        }

        return technicians.map((tech) => ({
            nik: tech.nik,
            status: 'failed' as const,
            error: errorMsg,
            warehouseId,
            warehouseName,
        }));
    } finally {
        if (context) {
            await context.close().catch(() => {});
        }
    }
}

/**
 * Bulk scrape teknisi stock:
 * - 1 Instance BrowserContext per 1 Gudang.
 * - Multi-gudang berjalan Paralel.
 * - Di dalam tiap gudang: Memproses NIK teknisi per batch (10 teknisi per putaran).
 * - Terus berjalan berkesinambungan sampai SELURUH teknisi selesai diperiksa.
 */
export async function bulkScrapeStockTeknisi(
    options: BulkScrapingOptions = {}
): Promise<BulkScrapingResult> {
    const chunkSize = options.chunkSizePerWarehouse ?? 10;
    const concurrencyPerWarehouse = options.concurrencyPerWarehouse ?? 2;

    actionLogger.info('[BulkScrape] Memulai bulk stock scraping multi-gudang (seluruh teknisi)', {
        chunkSize,
        concurrencyPerWarehouse,
        targetWarehouseId: options.warehouseId ?? 'all',
    });

    // 1. Ambil seluruh gudang dari master warehouse
    let whQuery = db
        .selectFrom('inventory.mas_wh')
        .select(['id', 'name', 'pic_1', 'pic_2'])
        .orderBy('id', 'asc');

    if (options.warehouseId) {
        whQuery = whQuery.where('id', '=', options.warehouseId);
    }

    const warehouses = await whQuery.execute();

    if (warehouses.length === 0) {
        actionLogger.warn('[BulkScrape] Tidak ada gudang ditemukan di database.');
        return { total: 0, success: 0, failed: 0, details: [] };
    }

    // 2. Siapkan worker task untuk setiap gudang yang memiliki akun Lensa aktif
    const workerParams: WarehouseWorkerParam[] = [];

    for (const wh of warehouses) {
        const candidates = await getWarehouseLensaCandidates({ warehouseId: wh.id });
        if (candidates.length === 0) {
            actionLogger.warn(
                `[BulkScrape] Gudang "${wh.name}" (id=${wh.id}) dilewati: Tidak ada akun Lensa yang terhubung.`
            );
            continue;
        }

        // Ambil SELURUH NIK teknisi di gudang ini (urutkan terlama belum discrape terlebih dahulu)
        const technicians = await db
            .selectFrom('hr.technicians as t')
            .select(['t.nik', 't.name'])
            .where('t.wh_id', '=', wh.id)
            .where('t.is_active', '=', true)
            .orderBy(sql`t.ref_intech_lensa->>'scraped_at' ASC NULLS FIRST`)
            .orderBy('t.nik', 'asc')
            .execute();

        if (technicians.length === 0) {
            actionLogger.info(
                `[BulkScrape] Gudang "${wh.name}" (id=${wh.id}) tidak memiliki teknisi yang perlu discrape.`
            );
            continue;
        }

        workerParams.push({
            warehouseId: wh.id,
            warehouseName: wh.name,
            candidates,
            technicians,
            concurrency: concurrencyPerWarehouse,
            chunkSize,
        });
    }

    if (workerParams.length === 0) {
        actionLogger.info(
            '[BulkScrape] Tidak ada teknisi atau akun gudang yang memenuhi syarat scraping.'
        );
        return { total: 0, success: 0, failed: 0, details: [] };
    }

    const grandTotal = workerParams.reduce((acc, w) => acc + w.technicians.length, 0);

    let totalProcessed = 0;
    let totalSuccess = 0;
    let totalFailed = 0;

    const reportProgress = async (chunkResults: ScrapingResult[], whName: string) => {
        totalProcessed += chunkResults.length;
        const succ = chunkResults.filter((r) => r.status === 'success').length;
        const fail = chunkResults.filter((r) => r.status === 'failed').length;
        totalSuccess += succ;
        totalFailed += fail;

        if (options.onProgress) {
            try {
                await options.onProgress({
                    total: grandTotal,
                    processed: totalProcessed,
                    success: totalSuccess,
                    failed: totalFailed,
                    warehouseName: whName,
                });
            } catch (_err) {
                // Abaikan kesalahan callback
            }
        }
    };

    for (const wp of workerParams) {
        wp.onChunkComplete = reportProgress;
    }

    actionLogger.info(
        `[BulkScrape] Meluncurkan ${workerParams.length} instance gudang paralel (total target seluruh teknisi: ${grandTotal})...`
    );

    // 3. Jalankan seluruh gudang secara PARALEL (1 context per gudang, loop internal 10 per putaran)
    const warehouseExecutionResults = await Promise.all(
        workerParams.map((param) => scrapeWarehouseWorker(param))
    );

    // 4. Kumpulkan hasil keseluruhan dan ringkasan per gudang
    const allDetails = warehouseExecutionResults.flat();
    const byWarehouse: WarehouseScrapeSummary[] = workerParams.map((param, index) => {
        const whResults = warehouseExecutionResults[index];
        return {
            warehouseId: param.warehouseId,
            warehouseName: param.warehouseName,
            total: whResults.length,
            success: whResults.filter((r) => r.status === 'success').length,
            failed: whResults.filter((r) => r.status === 'failed').length,
        };
    });

    const summary: BulkScrapingResult = {
        total: allDetails.length,
        success: allDetails.filter((r) => r.status === 'success').length,
        failed: allDetails.filter((r) => r.status === 'failed').length,
        details: allDetails,
        byWarehouse,
    };

    actionLogger.info('[BulkScrape] Multi-warehouse bulk scraping seluruh teknisi selesai:', {
        total: summary.total,
        success: summary.success,
        failed: summary.failed,
        warehouses: byWarehouse.map((w) => `${w.warehouseName}: ${w.success}/${w.total} sukses`),
    });

    return summary;
}
