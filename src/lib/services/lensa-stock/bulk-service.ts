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
    isLensaAccountLockedError,
    isLensaAuthError,
} from '@/lib/lensa-scraper/lensa-auth-guard';
import {
    runIntechBatchWithWinFallback,
    scrapeStockTeknisiOnPage,
    setupContext,
    type StockTeknisiLensa,
} from '@/lib/lensa-scraper/lensa-scraper';
import { actionLogger } from '@/lib/logger';
import { redis } from '@/lib/redis';
import { checkWinSyncBridgeHealth } from '@/lib/workers/win-sync-bridge-client';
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
    if (params.status === 'success') {
        await db
            .updateTable('hr.technicians')
            .set({
                ref_intech_lensa: sql`${JSON.stringify({
                    status: 'success',
                    scraped_at: new Date().toISOString(),
                    error_message: null,
                    materials: params.materials,
                })}::jsonb`,
            })
            .where('nik', '=', params.nik)
            .execute();
        return;
    }

    await saveBatchTechnicianFailureCache([params.nik], params.errorMessage ?? 'Scrape gagal');
}

async function saveBatchTechnicianFailureCache(niks: string[], errorMessage: string) {
    if (niks.length === 0) return;
    const nowIso = new Date().toISOString();
    const failedPayload = JSON.stringify({
        status: 'failed',
        scraped_at: nowIso,
        error_message: errorMessage,
        materials: [],
    });
    await db
        .updateTable('hr.technicians')
        .set({
            ref_intech_lensa: sql`CASE
                WHEN ${sql.ref('ref_intech_lensa')}->>'status' = 'success' THEN
                    ${sql.ref('ref_intech_lensa')} || jsonb_build_object(
                        'last_sync_error', ${errorMessage}::text,
                        'last_failed_at', ${nowIso}::text
                    )
                ELSE
                    ${failedPayload}::jsonb
            END`,
        })
        .where(sql<boolean>`${sql.ref('nik')} = ANY(${niks}::text[])`)
        .execute();
}

/**
 * Worker untuk 1 gudang:
 * - Primary: Windows Sync Hub menjalankan seluruh NIK gudang paralel (AIMD, <=50% RAM).
 * - Failback otomatis: Playwright BrowserContext PIC gudang + micro-pool tab, termasuk penyelamatan NIK yang gagal parsial.
 */
async function scrapeWarehouseWorker(param: WarehouseWorkerParam): Promise<ScrapingResult[]> {
    const { warehouseId, warehouseName, candidates, technicians, chunkSize, onChunkComplete } =
        param;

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
                const failedTechs: Array<{ nik: string; name: string }> = [];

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
                        failedTechs.push(tech);
                    }
                }

                if (failedTechs.length > 0) {
                    actionLogger.warn(
                        `[BulkScrape][${warehouseName}] ${failedTechs.length} NIK gagal di Windows Hub; menyelamatkan via Playwright failback...`
                    );
                    const rescued = await scrapeWarehouseWorkerPlaywright({
                        ...param,
                        technicians: failedTechs,
                        onChunkComplete: undefined,
                    });
                    mapped.push(...rescued);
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

    const lockedUsernames = new Set<string>();
    for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
        const creds = candidates[cIdx];
        const cleanUser = creds.username.trim();
        if (lockedUsernames.has(cleanUser)) {
            actionLogger.warn(
                `[BulkScrape][${warehouseName}] Melewati kandidat ${creds.source.toUpperCase()} (${creds.username}) karena username tersebut dilaporkan terkunci.`
            );
            continue;
        }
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
            if (isLensaAccountLockedError(setupErr)) {
                lockedUsernames.add(cleanUser);
            }
            const isLast = cIdx === candidates.length - 1;
            actionLogger.warn(
                `[BulkScrape][${warehouseName}] Gagal login via ${creds.source.toUpperCase()} (${creds.username}): ${setupErr instanceof Error ? setupErr.message : String(setupErr)}${isLast ? '' : ' — mencoba fallback ke kandidat berikutnya'}`
            );
        }
    }

    if (!activeCreds || !context || !performLogin || !sessionKey) {
        const errorMsg = 'Seluruh akun Lensa (PIC 1 & PIC 2) gagal login ke sistem Lensa';
        await saveBatchTechnicianFailureCache(
            technicians.map((t) => t.nik),
            errorMsg
        );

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

                        await saveTechnicianIntechCache({
                            nik: tech.nik,
                            status: 'success',
                            errorMessage: null,
                            materials: scraped.materials,
                        });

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
                        if (isLensaAuthError(err)) {
                            throw err;
                        }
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
                await saveTechnicianIntechCache({
                    nik: tech.nik,
                    status: 'failed',
                    errorMessage: errorMsg,
                    materials: [],
                });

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
        await saveBatchTechnicianFailureCache(
            technicians.map((t) => t.nik),
            errorMsg
        );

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

    const hubHealth = await checkWinSyncBridgeHealth();
    const hubOnline = hubHealth.online;

    actionLogger.info(
        `[BulkScrape] Meluncurkan ${workerParams.length} instance gudang (${hubOnline ? 'pool=2 Windows Hub' : hubHealth.configured ? 'paralel Playwright (Hub offline failback)' : 'paralel Playwright'}, total target seluruh teknisi: ${grandTotal})...`
    );

    // 3. Jalankan seluruh gudang (dibatasi 2 paralel saat Windows Hub online agar tidak membanjiri TCP Lensa)
    const warehouseExecutionResults = hubOnline
        ? await asyncPool(2, workerParams, (param) => scrapeWarehouseWorker(param))
        : await Promise.all(workerParams.map((param) => scrapeWarehouseWorker(param)));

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
