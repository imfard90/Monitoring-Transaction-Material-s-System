/**
 * WO Lensa header + detail synchronization service.
 *
 * Runs the regular (on-demand / scheduled) scrape: pulls headers for every
 * warehouse that has a Lensa-credited PIC, then fills in missing material rows.
 * Free of Next.js request dependencies so it can run from the PM2 worker or CLI.
 */
import crypto from 'node:crypto';
import { sql } from 'kysely';
import { db } from '@/lib/db/db';
import {
    isRejectedWONumber,
    type MissingWOGiScrapeResult,
    type RejectedWOLensaItem,
    scrapeMissingWOGiHeaders,
    scrapeWOLensaDetails,
    scrapeWOLensaHeaders,
} from '@/lib/lensa-scraper/lensa-scraper';
import { actionLogger } from '@/lib/logger';
import { redis } from '@/lib/redis';
import { lensaEltRepository } from '@/lib/repositories/lensa-elt.repository';
import {
    type ScraperAction,
    scraperLogRepository,
} from '@/lib/repositories/scraper-log.repository';
import { findMatchingMasterWarehouse } from '@/lib/warehouse-helper';
import { checkWinSyncBridgeHealth } from '@/lib/workers/win-sync-bridge-client';
import {
    executeWithLensaFallback,
    getActiveWarehousesWithLensaCandidates,
    getWarehouseLensaCandidates,
} from '../lensa-credential-helper';
import { asyncPool } from '../lensa-crypto';
import { processRejectedWOLensaItems } from './rollback-service';
import type { WOLensaScrapeOutcome } from './types';

const MISSING_GI_CURSOR_KEY = 'wo_lensa:missing_gi_cursor_id';
const MISSING_GI_CURSOR_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * Mengambil daftar pemakaian_id non-rejected yang metadata utamanya sudah lengkap (memiliki gi_number).
 * Header dengan gi_number NULL/kosong sengaja dikecualikan agar tidak di-skip oleh filter seenIds
 * sehingga perubahan GI di Lensa otomatis ter-update saat sweep berjalan.
 */
export async function getExistingCompletedWOPemakaianIds(): Promise<string[]> {
    const existingHeaders = await db
        .selectFrom('inventory.wo_lensa_header')
        .select(['pemakaian_id'])
        .where(sql<boolean>`UPPER(COALESCE(wo_number, '')) NOT LIKE '%REJECTED%'`)
        .where('gi_number', 'is not', null)
        .where(sql<boolean>`TRIM(gi_number) <> ''`)
        .orderBy('created_at', 'desc')
        .limit(10000)
        .execute();
    return existingHeaders.map((h) => String(h.pemakaian_id));
}

/**
 * Service murni untuk eksekusi scraping WO Lensa (headers + details).
 * Bebas dari ketergantungan HTTP request Next.js (bisa dijalankan via Worker PM2 atau CLI).
 */
export async function executeWOLensaScraping(
    _perpage?: number,
    _fullLoop: boolean = false,
    action: ScraperAction = 'system'
): Promise<WOLensaScrapeOutcome> {
    const perpage = 100;
    try {
        const whTasks = await getActiveWarehousesWithLensaCandidates();

        if (whTasks.length === 0) {
            return {
                success: false,
                message:
                    'Tidak ada warehouse dengan PIC Lensa yang valid untuk melakukan scraping.',
            };
        }

        // Ambil header terkini yang sudah lengkap (non-rejected & memiliki gi_number) agar baris yang gi_number-nya masih kosong tetap ikut ter-update
        const existingPemakaianIds = await getExistingCompletedWOPemakaianIds();

        let trulyNewCount = 0;
        let updatedHeaderCount = 0;
        let totalUsersScraped = 0;
        const allRejectedHeaders: RejectedWOLensaItem[] = [];
        const hubHealth = await checkWinSyncBridgeHealth();
        const hubOnline = hubHealth.online;
        const warehousePoolSize = hubOnline ? 2 : 5;
        const executionSourceLabel = hubOnline
            ? 'windows-hub'
            : hubHealth.configured
              ? 'playwright-failback'
              : 'playwright';

        const headerResults = await asyncPool(warehousePoolSize, whTasks, async (task) => {
            try {
                const newHeaders = await executeWithLensaFallback(
                    task.candidates,
                    async (creds) => {
                        const taskRejected: RejectedWOLensaItem[] = [];
                        const headers = await scrapeWOLensaHeaders(
                            existingPemakaianIds,
                            creds.username,
                            creds.password,
                            perpage,
                            false,
                            taskRejected
                        );
                        if (taskRejected.length > 0) {
                            allRejectedHeaders.push(...taskRejected);
                        }
                        actionLogger.info(
                            `[WO][${task.warehouseName}] PIC ${creds.username} → ${headers.length} headers`
                        );
                        return headers.map((h) => ({
                            ...h,
                            scraped_by_username: creds.username,
                            nama_gudang: h.nama_gudang || task.warehouseName,
                        }));
                    },
                    `WO-Lensa[${task.warehouseName}]`
                );
                totalUsersScraped++;
                return newHeaders;
            } catch (e: unknown) {
                actionLogger.error(
                    `[WO][${task.warehouseName}] Seluruh PIC gagal: ${
                        e instanceof Error ? e.message : e
                    }`
                );
                return [];
            }
        });

        // 1. Rollback & bersihkan data lokal jika ada pemakaian_id yang berubah REJECTED di Lensa
        if (allRejectedHeaders.length > 0) {
            actionLogger.info(
                `[syncWOLensa] Memproses ${allRejectedHeaders.length} WO berstatus REJECTED yang terdeteksi dari Lensa...`
            );
            await processRejectedWOLensaItems(allRejectedHeaders, 'sync-service');
        }

        const allNewHeaders = headerResults.flat();

        const filteredHeaders = allNewHeaders.filter((h) => !isRejectedWONumber(h.wo_number));

        const uniqueHeadersMap = new Map<string, (typeof filteredHeaders)[number]>();
        for (const h of filteredHeaders) {
            uniqueHeadersMap.set(h.pemakaian_id, h);
        }
        const deduplicatedHeaders = Array.from(uniqueHeadersMap.values());

        // Ingest headers ke staging dan proses via Database-Centric ELT (ADR-007)
        if (deduplicatedHeaders.length > 0) {
            const numericCandidateIds = deduplicatedHeaders
                .map((h) => String(h.pemakaian_id).trim())
                .filter((id) => /^\d+$/.test(id));
            const preExistingRows =
                numericCandidateIds.length > 0
                    ? await db
                          .selectFrom('inventory.wo_lensa_header')
                          .select(['pemakaian_id'])
                          .where(sql<boolean>`pemakaian_id = ANY(${numericCandidateIds}::bigint[])`)
                          .execute()
                    : [];
            const preExistingSet = new Set(preExistingRows.map((r) => String(r.pemakaian_id)));
            const expectedNewCount = deduplicatedHeaders.filter(
                (h) => !preExistingSet.has(String(h.pemakaian_id))
            ).length;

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
                    `SP ELT WO Lensa gagal memproses batch headers ${batchId} (errorCount=${errorCount})`
                );
            }
            trulyNewCount = Math.min(processedCount, expectedNewCount);
            updatedHeaderCount = Math.max(0, processedCount - trulyNewCount);
            for (const h of deduplicatedHeaders) {
                existingPemakaianIds.push(String(h.pemakaian_id));
            }
        }

        const postSweepHubOnline = (await checkWinSyncBridgeHealth()).online;
        await syncMissingWOLensaDetails({ hubOnline: postSweepHubOnline });
        const syncedGiCount = await syncMissingWOGiNumbers({
            limit: action === 'manual' ? 200 : 150,
            action,
            hubOnline: postSweepHubOnline,
        }).catch((err) => {
            actionLogger.warn('[WO-Lensa] Gagal menjalankan syncMissingWOGiNumbers:', {
                error: err instanceof Error ? err.message : String(err),
            });
            return 0;
        });

        const totalUpdatedCount = syncedGiCount + updatedHeaderCount;
        const totalSynced = trulyNewCount + totalUpdatedCount;
        const akunLabel =
            totalUsersScraped < whTasks.length
                ? `${totalUsersScraped}/${whTasks.length} akun`
                : `${totalUsersScraped} akun`;
        const resumeResult =
            totalSynced > 0
                ? `Sukses ${trulyNewCount} data WO baru${totalUpdatedCount > 0 ? `, ${totalUpdatedCount} diperbarui` : ''} (${akunLabel}, ${executionSourceLabel})`
                : `Selesai: Tidak ada data WO baru (${akunLabel}, ${executionSourceLabel})`;

        await scraperLogRepository
            .insertLog({
                scraper_type: 'wo_lensa',
                action,
                resume_result: resumeResult,
            })
            .catch((err) => {
                actionLogger.warn('[WO-Lensa] Gagal mencatat scraper_cronjob_log:', err);
            });

        return {
            success: true,
            message: `Scraping selesai. ${trulyNewCount} data WO Lensa baru berhasil disimpan (${totalUpdatedCount} header diperbarui).`,
            newCount: trulyNewCount,
        };
    } catch (error: unknown) {
        actionLogger.error(
            'Trigger WO scraping error:',
            error instanceof Error ? error : new Error(String(error))
        );
        const errMsg =
            error instanceof Error
                ? error.message
                : 'Terjadi kesalahan saat sinkronisasi WO Lensa.';
        await scraperLogRepository
            .insertLog({
                scraper_type: 'wo_lensa',
                action,
                resume_result: `Gagal: ${errMsg}`,
            })
            .catch((err) => {
                actionLogger.warn('[WO-Lensa] Gagal mencatat scraper_cronjob_log:', err);
            });
        return {
            success: false,
            message: errMsg,
        };
    }
}

/**
 * Sinkronisasi detail material untuk header-header WO Lensa yang belum memiliki baris material di wo_lensa_list.
 */
export async function syncMissingWOLensaDetails(options?: {
    hubOnline?: boolean;
}): Promise<number> {
    const headersMissingDetails = await db
        .selectFrom('inventory.wo_lensa_header as h')
        .leftJoin('inventory.wo_lensa_list as l', 'l.header_id', 'h.id')
        .select(['h.id', 'h.pemakaian_id', 'h.nama_gudang', 'h.type'])
        .where('l.id', 'is', null)
        .execute();

    if (headersMissingDetails.length === 0) return 0;

    const whs = await db
        .selectFrom('inventory.mas_wh')
        .select(['id', 'name', 'pic_1', 'pic_2'])
        .execute();

    const groupedHeaders: Record<string, typeof headersMissingDetails> = {};
    for (const h of headersMissingDetails) {
        const gudang = h.nama_gudang || 'UNKNOWN';
        if (!groupedHeaders[gudang]) groupedHeaders[gudang] = [];
        groupedHeaders[gudang].push(h);
    }

    const tasks = await Promise.all(
        Object.keys(groupedHeaders).map(async (gudang) => {
            const matchedWh = findMatchingMasterWarehouse(gudang, whs);
            const candidates = await getWarehouseLensaCandidates({
                warehouseId: matchedWh?.id,
                warehouseName: gudang,
                includeSystemFallback: false,
            });
            if (candidates.length === 0) return null;
            return {
                gudang,
                candidates,
                headers: groupedHeaders[gudang],
            };
        })
    ).then((t) => t.filter((item): item is NonNullable<typeof item> => item !== null));

    let insertedDetailsCount = 0;

    const hubOnline = options?.hubOnline ?? (await checkWinSyncBridgeHealth()).online;
    const detailPoolSize = hubOnline ? 2 : 5;
    const detailResults = await asyncPool(detailPoolSize, tasks, async (task) => {
        const { candidates, headers, gudang } = task;
        try {
            return await executeWithLensaFallback(
                candidates,
                async (creds) => {
                    return await scrapeWOLensaDetails(
                        headers.map((h) => ({
                            id: Number(h.id),
                            pemakaian_id: String(h.pemakaian_id),
                            type: (h as { type?: string | null }).type || 'assurance',
                        })),
                        creds.username,
                        creds.password,
                        5
                    );
                },
                `WO-Lensa-Detail[${gudang}]`
            );
        } catch (e: unknown) {
            actionLogger.error(
                `Failed to scrape details for WO gudang ${gudang}:`,
                e instanceof Error ? e : new Error(String(e))
            );
            return [];
        }
    });

    const allDetails = detailResults.flat();

    if (allDetails.length > 0) {
        const detailPayload = allDetails
            .filter((d) => d.pemakaian_id && d.materials && d.materials.length > 0)
            .map((d) => ({
                pemakaian_id: d.pemakaian_id,
                items: d.materials,
            }));

        if (detailPayload.length > 0) {
            const detailBatchId = crypto.randomUUID();
            await lensaEltRepository.insertWOLensaStagingBatch(
                detailBatchId,
                detailPayload,
                'system'
            );
            const { processedCount, errorCount } =
                await lensaEltRepository.processWOLensaStaging(detailBatchId);
            if (errorCount > 0) {
                throw new Error(
                    `SP ELT WO Lensa gagal memproses batch detail ${detailBatchId} (errorCount=${errorCount})`
                );
            }
            insertedDetailsCount += processedCount;
        }
    }

    // Refresh MViews Lensa secara aman dengan advisory lock
    await lensaEltRepository.refreshLensaMaterializedViewsSafe();

    return insertedDetailsCount;
}

/**
 * Memperbarui header WO Lensa yang sudah ada di database tetapi `gi_number`-nya masih kosong.
 * Menggunakan cursor ID di Redis agar seluruh periode (termasuk bulan lama seperti Okt 2026)
 * tersisir secara merata dan deterministik tanpa terhalang batas paginasi listing.
 */
export async function syncMissingWOGiNumbers(options?: {
    limit?: number;
    action?: ScraperAction;
    hubOnline?: boolean;
}): Promise<number> {
    const limit = Math.max(1, Math.min(options?.limit ?? 250, 1000));
    const action: ScraperAction = options?.action ?? 'system';

    const rawCursor = await redis.get(MISSING_GI_CURSOR_KEY).catch(() => null);
    const parsedCursor = rawCursor ? Number.parseInt(rawCursor, 10) : 0;
    let cursorId = Number.isFinite(parsedCursor) && parsedCursor > 0 ? parsedCursor : 0;

    const queryMissingGiBatch = (afterId: number) =>
        db
            .selectFrom('inventory.wo_lensa_header')
            .select(['id', 'pemakaian_id', 'wo_number', 'nama_gudang'])
            .where(sql<boolean>`UPPER(COALESCE(wo_number, '')) NOT LIKE '%REJECTED%'`)
            .where('wo_number', 'is not', null)
            .where(sql<boolean>`TRIM(wo_number) <> ''`)
            .where((eb) => eb.or([eb('gi_number', 'is', null), sql<boolean>`TRIM(gi_number) = ''`]))
            .where('id', '>', String(afterId))
            .orderBy('id', 'asc')
            .limit(limit)
            .execute();

    let headersMissingGi = await queryMissingGiBatch(cursorId);
    if (headersMissingGi.length === 0 && cursorId > 0) {
        cursorId = 0;
        headersMissingGi = await queryMissingGiBatch(0);
    }

    if (headersMissingGi.length === 0) {
        await redis
            .set(MISSING_GI_CURSOR_KEY, '0', 'EX', MISSING_GI_CURSOR_TTL_SECONDS)
            .catch(() => {});
        return 0;
    }

    const nextCursor =
        headersMissingGi.length < limit
            ? 0
            : Number(headersMissingGi[headersMissingGi.length - 1].id);

    const whs = await db
        .selectFrom('inventory.mas_wh')
        .select(['id', 'name', 'pic_1', 'pic_2'])
        .execute();

    const groupedHeaders = new Map<
        string,
        {
            warehouseName: string;
            items: Array<{ pemakaian_id: string; wo_number: string }>;
        }
    >();

    for (const h of headersMissingGi) {
        const woNo = h.wo_number ? String(h.wo_number).trim() : '';
        if (!woNo) continue;
        const whName = h.nama_gudang || 'UNKNOWN';
        let group = groupedHeaders.get(whName);
        if (!group) {
            group = {
                warehouseName: whName,
                items: [],
            };
            groupedHeaders.set(whName, group);
        }
        group.items.push({
            pemakaian_id: String(h.pemakaian_id),
            wo_number: woNo,
        });
    }

    const tasks = await Promise.all(
        Array.from(groupedHeaders.values()).map(async (group) => {
            const matchedWh = findMatchingMasterWarehouse(group.warehouseName, whs);
            const candidates = await getWarehouseLensaCandidates({
                warehouseId: matchedWh?.id,
                warehouseName: matchedWh?.name ?? group.warehouseName,
                includeSystemFallback: false,
            });
            if (candidates.length === 0) return null;
            return {
                warehouseName: matchedWh?.name ?? group.warehouseName,
                candidates,
                targets: group.items,
            };
        })
    ).then((t) => t.filter((item): item is NonNullable<typeof item> => item !== null));

    if (tasks.length === 0) return 0;

    const hubOnline = options?.hubOnline ?? (await checkWinSyncBridgeHealth()).online;
    const giPoolSize = hubOnline ? 2 : 5;
    // 1. Backfill metadata via Windows Hub (chunked max 100 per call) -> Playwright failback
    const GI_BACKFILL_CHUNK_SIZE = 100;
    let succeededChunks = 0;
    let failedChunks = 0;
    const batchResults = await asyncPool(
        giPoolSize,
        tasks,
        async (task): Promise<MissingWOGiScrapeResult> => {
            const aggregated: MissingWOGiScrapeResult = {
                updatedHeaders: [],
                rejectedHeaders: [],
            };
            for (let i = 0; i < task.targets.length; i += GI_BACKFILL_CHUNK_SIZE) {
                const chunk = task.targets.slice(i, i + GI_BACKFILL_CHUNK_SIZE);
                try {
                    const chunkRes = await executeWithLensaFallback(
                        task.candidates,
                        async (creds) =>
                            scrapeMissingWOGiHeaders(chunk, creds.username, creds.password),
                        `WO-GI-Backfill[${task.warehouseName}]`
                    );
                    aggregated.updatedHeaders.push(...chunkRes.updatedHeaders);
                    aggregated.rejectedHeaders.push(...chunkRes.rejectedHeaders);
                    succeededChunks++;
                } catch (err) {
                    failedChunks++;
                    actionLogger.error(
                        `[WO-GI-Backfill][${task.warehouseName}] Gagal cek GI kosong (chunk ${Math.floor(i / GI_BACKFILL_CHUNK_SIZE) + 1}):`,
                        err instanceof Error ? err : new Error(String(err))
                    );
                }
            }
            return aggregated;
        }
    );

    if (succeededChunks > 0 || failedChunks === 0) {
        await redis
            .set(MISSING_GI_CURSOR_KEY, String(nextCursor), 'EX', MISSING_GI_CURSOR_TTL_SECONDS)
            .catch(() => {});
    }

    const rejectedItems = batchResults.flatMap((r) => r.rejectedHeaders);
    if (rejectedItems.length > 0) {
        await processRejectedWOLensaItems(rejectedItems, 'gi-backfill-service');
    }

    const updatedHeadersMap = new Map<string, MissingWOGiScrapeResult['updatedHeaders'][number]>();
    for (const res of batchResults) {
        for (const hdr of res.updatedHeaders) {
            if (!isRejectedWONumber(hdr.wo_number)) {
                updatedHeadersMap.set(String(hdr.pemakaian_id), hdr);
            }
        }
    }

    const headersToUpsert = Array.from(updatedHeadersMap.values());
    if (headersToUpsert.length === 0) {
        return 0;
    }

    const batchId = crypto.randomUUID();
    await lensaEltRepository.insertWOLensaStagingBatch(batchId, headersToUpsert, action);
    const { processedCount, errorCount } = await lensaEltRepository.processWOLensaStaging(batchId);
    if (errorCount > 0) {
        throw new Error(
            `SP ELT WO Lensa gagal memproses backfill GI batch ${batchId} (errorCount=${errorCount})`
        );
    }
    await lensaEltRepository.refreshLensaMaterializedViewsSafe();

    actionLogger.info(
        `[WO-GI-Backfill] Berhasil memperbarui ${processedCount} header WO dengan GI number terbaru (batch=${headersMissingGi.length}, cursor_next=${nextCursor}).`
    );

    return processedCount;
}
