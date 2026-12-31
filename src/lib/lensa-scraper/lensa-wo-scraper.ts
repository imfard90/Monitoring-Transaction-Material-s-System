import { format } from 'date-fns';
import { actionLogger } from '@/lib/logger';
import { redis } from '../redis';
import { parseBapbPdfBuffer } from './bapb-pdf-parser';
import { isLensaAuthError } from './lensa-auth-guard';
import {
    asyncPool,
    fetchPageJSON,
    LENSA_URL,
    type LensaPage,
    type LensaPerformLogin,
    type LensaSafeGoto,
    parseLensaDate,
    setupContext,
    touchBrowserLeaseActivity,
    withPromiseTimeout,
} from './lensa-browser';

import {
    allBeforeCutoff,
    CUTOFF_DATE,
    getWOPrefixes,
    isBeforeCutoff,
    isRejectedWONumber,
    isWithinCutoff,
    partitionWOPrefixes,
    selectBestCandidateWOLensaHeader,
} from './lensa-wo-helpers';

export {
    allBeforeCutoff,
    CUTOFF_DATE,
    getWOPrefixes,
    isBeforeCutoff,
    isRejectedWONumber,
    isWithinCutoff,
    selectBestCandidateWOLensaHeader,
};

export interface WOLensaHeader {
    pemakaian_id: string;
    gi_number: string | null;
    nama_gudang: string | null;
    nik_pemakai: string | null;
    tanggal_update: string | null;
    formatted_date: string | null;
    type: string | null;
    wbs: string | null;
    wo_number: string | null;
}

export interface RejectedWOLensaItem {
    pemakaian_id: string;
    wo_number: string | null;
    nama_gudang?: string | null;
    nik_pemakai?: string | null;
}

const MAX_PAGES_DEFAULT = 50;
const MAX_PAGES_PREFIX = 50;
const CONSECUTIVE_STOP_THRESHOLD = 2;

function processItems(
    items: Array<Record<string, unknown>>,
    seenIds: Set<string>,
    results: WOLensaHeader[],
    rejectedResults?: RejectedWOLensaItem[]
): { found: number; added: number; filtered: number; rejected: number } {
    let found = 0;
    let added = 0;
    let filtered = 0;
    let rejected = 0;

    for (const item of items) {
        const pemakaianId = String(item.pemakaian_id ?? '').trim();
        if (!pemakaianId || pemakaianId === 'undefined') continue;

        const rawDate = item.tanggal_update?.toString() || null;
        found++;

        if (!isWithinCutoff(rawDate)) {
            filtered++;
            continue;
        }

        const woNumber = item.wo_number?.toString() || null;
        if (isRejectedWONumber(woNumber)) {
            filtered++;
            rejected++;
            if (rejectedResults) {
                rejectedResults.push({
                    pemakaian_id: pemakaianId,
                    wo_number: woNumber,
                    nama_gudang: item.nama_gudang?.toString() || null,
                    nik_pemakai: item.nik_pemakai?.toString() || null,
                });
            }
            continue;
        }

        if (seenIds.has(pemakaianId)) continue;
        seenIds.add(pemakaianId);
        added++;

        const parsedDate = parseLensaDate(rawDate);
        results.push({
            pemakaian_id: pemakaianId,
            gi_number: item.gi_number?.toString().trim() || null,
            nama_gudang: item.nama_gudang?.toString().trim() || null,
            nik_pemakai: item.nik_pemakai?.toString() || null,
            tanggal_update: rawDate,
            formatted_date: parsedDate ? format(parsedDate, 'yyyy-MM-dd') : null,
            type: item.type?.toString() || null,
            wbs: item.wbs?.toString().trim() || null,
            wo_number: item.wo_number?.toString().trim() || null,
        });
    }

    return { found, added, filtered, rejected };
}

async function scrapeDefaultEndpoint(
    page: LensaPage,
    performLogin: LensaPerformLogin,
    safeGoto: LensaSafeGoto,
    perpage: number,
    seenIds: Set<string>,
    results: WOLensaHeader[],
    rejectedResults?: RejectedWOLensaItem[]
): Promise<void> {
    const url1 = `${LENSA_URL}/teknisi/wo-data?page=1&perpage=${perpage}&search=&orderBy=gi_number&orderDirection=desc`;
    actionLogger.info('  [Default] Fetching page 1 (adaptive multi-page)...');
    const resp1 = await fetchPageJSON(page, url1, performLogin, safeGoto, { throwOnFailure: true });

    const items1 = resp1?.data || [];
    const lastPage = resp1?.pagination?.last_page ?? 1;
    let pagesFetched = 1;

    const stats1 = processItems(items1, seenIds, results, rejectedResults);
    actionLogger.info(
        `   [Default] page 1: items=${items1.length} found=${stats1.found} added=${stats1.added} filtered=${stats1.filtered} (cutoff=${format(CUTOFF_DATE, 'yyyy-MM-dd')})`
    );

    let consecutiveBelowCutoff = allBeforeCutoff(items1) ? 1 : 0;
    const maxPages = Math.min(lastPage, MAX_PAGES_DEFAULT);

    for (let p = 2; p <= maxPages; p++) {
        if (consecutiveBelowCutoff >= CONSECUTIVE_STOP_THRESHOLD) break;

        const url = `${LENSA_URL}/teknisi/wo-data?page=${p}&perpage=${perpage}&search=&orderBy=gi_number&orderDirection=desc`;
        const resp = await fetchPageJSON(page, url, performLogin, safeGoto, {
            throwOnFailure: true,
        });
        const items = resp?.data || [];
        pagesFetched++;

        processItems(items, seenIds, results, rejectedResults);

        if (allBeforeCutoff(items)) {
            consecutiveBelowCutoff++;
        } else {
            consecutiveBelowCutoff = 0;
        }

        if (items.length === 0) break;
    }

    actionLogger.info(
        `  [Default] Done pages=${pagesFetched}/${lastPage} (cap ${MAX_PAGES_DEFAULT})`
    );
}

async function runWithPagePool<T>(
    context: Awaited<ReturnType<typeof setupContext>>['context'],
    poolSize: number,
    items: readonly T[],
    fn: (slotPage: LensaPage, item: T, index: number) => Promise<void>,
    options?: { signal?: AbortSignal }
): Promise<void> {
    if (items.length === 0) return;
    const actualPool = Math.max(1, Math.min(poolSize, items.length));
    const slotPages: LensaPage[] = [];

    let nextIdx = 0;
    let firstFatalError: unknown = null;
    try {
        for (let i = 0; i < actualPool; i++) {
            slotPages.push(
                await withPromiseTimeout(context.newPage(), 15_000, `context.newPage(woPool-${i})`)
            );
        }

        const workers = slotPages.map(async (slotPage) => {
            while (!firstFatalError && !options?.signal?.aborted) {
                const currentIdx = nextIdx++;
                if (currentIdx >= items.length) break;
                touchBrowserLeaseActivity();
                try {
                    await fn(slotPage, items[currentIdx], currentIdx);
                } catch (err) {
                    if (!firstFatalError) {
                        firstFatalError = err;
                    }
                    break;
                }
            }
        });
        await Promise.allSettled(workers);
        if (firstFatalError) {
            throw firstFatalError;
        }
    } finally {
        await Promise.all(
            slotPages.map((p) =>
                withPromiseTimeout(p.close(), 8_000, 'woPoolPage.close').catch(() => {})
            )
        );
    }
}

async function scrapePrefixEndpoint(
    page: LensaPage,
    performLogin: LensaPerformLogin,
    safeGoto: LensaSafeGoto,
    perpage: number,
    prefix: string,
    seenIds: Set<string>,
    results: WOLensaHeader[],
    rejectedResults?: RejectedWOLensaItem[]
): Promise<{ rawLastPage: number }> {
    const encodedPrefix = encodeURIComponent(prefix);
    const url1 = `${LENSA_URL}/teknisi/wo-data?page=1&perpage=${perpage}&search=${encodedPrefix}&orderBy=tanggal_update&orderDirection=asc`;
    actionLogger.info(`  [${prefix}] Fetching page 1...`);
    const resp1 = await fetchPageJSON(page, url1, performLogin, safeGoto, { throwOnFailure: true });

    const items1 = resp1?.data || [];
    const lastPage = resp1?.pagination?.last_page ?? 1;
    let pagesFetched = 1;

    const stats1 = processItems(items1, seenIds, results, rejectedResults);
    actionLogger.info(
        `   [${prefix}] page 1: items=${items1.length} found=${stats1.found} added=${stats1.added} filtered=${stats1.filtered} (cutoff=${format(CUTOFF_DATE, 'yyyy-MM-dd')})`
    );

    const maxPages = Math.min(lastPage, MAX_PAGES_PREFIX);

    for (let p = 2; p <= maxPages; p++) {
        const url = `${LENSA_URL}/teknisi/wo-data?page=${p}&perpage=${perpage}&search=${encodedPrefix}&orderBy=tanggal_update&orderDirection=asc`;
        const resp = await fetchPageJSON(page, url, performLogin, safeGoto, {
            throwOnFailure: true,
        });
        const items = resp?.data || [];
        pagesFetched++;

        processItems(items, seenIds, results, rejectedResults);

        if (items.length === 0) break;
    }

    actionLogger.info(
        `  [${prefix}] Done pages=${pagesFetched}/${lastPage} (cap ${MAX_PAGES_PREFIX})`
    );
    return { rawLastPage: lastPage };
}

/**
 * Scrape WO Lensa headers untuk SATU akun PIC.
 *
 * Strategi (v4 adaptive cutoff & data-driven prefix + year-rollover):
 *   1) Default endpoint: sort by gi_number desc, adaptive multi-page
 *      (stop jika N halaman berturut-turut semua < cutoff, cap 50).
 *   2) Prefix loop via `getWOPrefixes(CUTOFF_DATE)`:
 *      - Statis: INC, SC, PDA, LP, TIF, 1-1, AOb0, 801Mg
 *      - Bulanan (yyMM): yyMM, DGPSyyMM, FMCyyMM, AOi4yyMM, AOk4yyMM
 *      - Rollover week-year akhir Desember (yy12) & lookahead bulan baru saat tgl >= 25
 */
export async function scrapeWOLensaHeaders(
    existingPemakaianIds: string[],
    customUsername?: string,
    customPassword?: string,
    perpage: number = 100,
    _fullLoop: boolean = false,
    rejectedResults?: RejectedWOLensaItem[]
): Promise<WOLensaHeader[]> {
    const username = customUsername || process.env.LENSA_USERNAME;
    const password = customPassword || process.env.LENSA_PASSWORD;
    if (!username || !password) throw new Error('LENSA_USERNAME or LENSA_PASSWORD is not set');

    const { context, page, safeGoto, performLogin } = await setupContext(username, password);

    try {
        const newHeaders: WOLensaHeader[] = [];
        const seenIds = new Set<string>(existingPemakaianIds);

        await scrapeDefaultEndpoint(
            page,
            performLogin,
            safeGoto,
            perpage,
            seenIds,
            newHeaders,
            rejectedResults
        );

        const { primaryPrefixes, childPrefixesByBase } = partitionWOPrefixes(
            getWOPrefixes(CUTOFF_DATE)
        );
        const fallbackSubPrefixes: string[] = [];
        const failedPrimaryPrefixes: string[] = [];
        const failedChildPrefixes: string[] = [];

        const runPrefixWithErrorHandling = async (
            slotPage: LensaPage,
            prefix: string,
            allowChildFallback: boolean
        ) => {
            try {
                const { rawLastPage } = await scrapePrefixEndpoint(
                    slotPage,
                    performLogin,
                    safeGoto,
                    perpage,
                    prefix,
                    seenIds,
                    newHeaders,
                    rejectedResults
                );
                if (allowChildFallback && rawLastPage >= MAX_PAGES_PREFIX) {
                    const children = childPrefixesByBase.get(prefix);
                    if (children?.length) {
                        fallbackSubPrefixes.push(...children);
                    }
                }
            } catch (err) {
                if (isLensaAuthError(err)) {
                    throw err;
                }
                const msg = err instanceof Error ? err.message : String(err);
                if (/has been closed|Target closed/i.test(msg)) {
                    throw err;
                }
                if (allowChildFallback) {
                    failedPrimaryPrefixes.push(prefix);
                } else {
                    failedChildPrefixes.push(prefix);
                }
                actionLogger.warn(`[WO-HEADERS] Prefix '${prefix}' gagal diambil: ${msg}`);
                if (allowChildFallback) {
                    const children = childPrefixesByBase.get(prefix);
                    if (children?.length) {
                        fallbackSubPrefixes.push(...children);
                    }
                }
            }
        };

        await runWithPagePool(context, 2, primaryPrefixes, async (slotPage, prefix) => {
            await runPrefixWithErrorHandling(slotPage, prefix, true);
        });

        if (fallbackSubPrefixes.length > 0) {
            await runWithPagePool(context, 2, fallbackSubPrefixes, async (slotPage, prefix) => {
                await runPrefixWithErrorHandling(slotPage, prefix, false);
            });
        }

        const isExcessiveFailure = (failedCount: number, totalCount: number) =>
            failedCount > 0 &&
            (failedCount === totalCount || (failedCount >= 3 && failedCount * 4 >= totalCount));

        if (
            isExcessiveFailure(failedPrimaryPrefixes.length, primaryPrefixes.length) ||
            isExcessiveFailure(failedChildPrefixes.length, fallbackSubPrefixes.length)
        ) {
            const totalFailed = failedPrimaryPrefixes.length + failedChildPrefixes.length;
            const totalExecuted = primaryPrefixes.length + fallbackSubPrefixes.length;
            const sampleFailed = [...failedPrimaryPrefixes, ...failedChildPrefixes].slice(0, 5);
            throw new Error(
                `Scraping WO headers tidak lengkap (${totalFailed}/${totalExecuted} prefix gagal: ${sampleFailed.join(', ')})`
            );
        }

        return newHeaders;
    } catch (error) {
        actionLogger.error(
            'WO Header sync error:',
            error instanceof Error ? error : new Error(String(error))
        );
        throw error;
    } finally {
        await context.close();
    }
}

/**
 * Scrape WO Lensa headers by looping technician NIKs (Nightly Deep Sweep at 02:00 AM).
 * - Queries: ${LENSA_URL}/teknisi/wo-data?page=1&perpage=${perpage}&search=${encodeURIComponent(nik)}&orderBy=tanggal_update&orderDirection=desc
 * - Retry up to 3 times on network/server error per NIK
 * - Honors cutoff date, deduplication, and multi-page pagination
 */
export async function scrapeWOLensaHeadersByNik(
    niks: string[],
    existingPemakaianIds: string[],
    customUsername?: string,
    customPassword?: string,
    perpage: number = 100,
    retryLimit: number = 3,
    rejectedResults?: RejectedWOLensaItem[],
    signal?: AbortSignal
): Promise<WOLensaHeader[]> {
    const username = customUsername || process.env.LENSA_USERNAME;
    const password = customPassword || process.env.LENSA_PASSWORD;
    if (!username || !password) throw new Error('LENSA_USERNAME or LENSA_PASSWORD is not set');
    if (signal?.aborted) {
        throw new Error('Sweep NIK WO Lensa dibatalkan karena melewati batas waktu.');
    }

    const cleanNiks = niks.map((n) => n.trim()).filter(Boolean);
    if (cleanNiks.length === 0) return [];

    const { context, safeGoto, performLogin } = await setupContext(username, password);

    try {
        const newHeaders: WOLensaHeader[] = [];
        const seenIds = new Set<string>(existingPemakaianIds);
        const failedNiks: string[] = [];

        await runWithPagePool(
            context,
            3,
            cleanNiks,
            async (slotPage, nik) => {
                let attempt = 0;
                let success = false;

                while (attempt < retryLimit && !success && !signal?.aborted) {
                    attempt++;
                    try {
                        const url1 = `${LENSA_URL}/teknisi/wo-data?page=1&perpage=${perpage}&search=${encodeURIComponent(
                            nik
                        )}&orderBy=tanggal_update&orderDirection=desc`;

                        const resp1 = await fetchPageJSON(slotPage, url1, performLogin, safeGoto, {
                            throwOnFailure: true,
                        });
                        const items1 = resp1?.data || [];
                        const lastPage = resp1?.pagination?.last_page ?? 1;

                        processItems(items1, seenIds, newHeaders, rejectedResults);

                        // Ambil halaman berikutnya jika ada (cap 10 halaman per teknisi)
                        // CATATAN: DILARANG break berdasarkan allBeforeCutoff di sini karena Lensa mengurutkan
                        // tanggal_update secara abjad string ("DD/MM/YYYY"), bukan tanggal kronologis.
                        // Baris baru (misal 08/11/2026) dapat berada di halaman 6 setelah baris lama (28/08/2026) di halaman 2.
                        const maxPages = Math.min(lastPage, 10);
                        for (let p = 2; p <= maxPages; p++) {
                            if (signal?.aborted) break;
                            const urlP = `${LENSA_URL}/teknisi/wo-data?page=${p}&perpage=${perpage}&search=${encodeURIComponent(
                                nik
                            )}&orderBy=tanggal_update&orderDirection=desc`;
                            const respP = await fetchPageJSON(
                                slotPage,
                                urlP,
                                performLogin,
                                safeGoto,
                                {
                                    throwOnFailure: true,
                                }
                            );
                            const itemsP = respP?.data || [];
                            if (itemsP.length === 0) break;
                            processItems(itemsP, seenIds, newHeaders, rejectedResults);
                        }

                        success = true;
                    } catch (err) {
                        if (isLensaAuthError(err)) {
                            throw err;
                        }
                        const msg = err instanceof Error ? err.message : String(err);
                        if (/has been closed|Target closed/i.test(msg)) {
                            throw err;
                        }
                        actionLogger.warn(
                            `[WO-NIK][Attempt ${attempt}/${retryLimit}] Gagal scrape NIK ${nik}: ${msg}`
                        );
                        if (attempt < retryLimit && !signal?.aborted) {
                            await new Promise((resolve) => setTimeout(resolve, 1500));
                        }
                    }
                }

                if (!success && !signal?.aborted) {
                    failedNiks.push(nik);
                    actionLogger.error(
                        `[WO-NIK] Semua ${retryLimit} percobaan gagal untuk NIK ${nik}`
                    );
                }
            },
            { signal }
        );

        if (signal?.aborted) {
            throw new Error('Sweep NIK WO Lensa dibatalkan karena melewati batas waktu.');
        }

        if (
            failedNiks.length > 0 &&
            (failedNiks.length === cleanNiks.length ||
                (failedNiks.length >= 5 && failedNiks.length * 4 >= cleanNiks.length))
        ) {
            throw new Error(
                `Sweep NIK WO Lensa tidak lengkap (${failedNiks.length}/${cleanNiks.length} NIK gagal: ${failedNiks.slice(0, 5).join(', ')})`
            );
        }

        return newHeaders;
    } catch (error) {
        actionLogger.error(
            'WO Header NIK sweep error:',
            error instanceof Error ? error : new Error(String(error))
        );
        throw error;
    } finally {
        await context.close().catch(() => {});
    }
}

/**
 * Search single WO Lensa header on Lensa API by search keyword (No WO or Pemakaian ID).
 * Used as fallback / direct search when pulling WO details.
 */
export async function searchSingleWOLensaHeader(
    query: string,
    customUsername?: string,
    customPassword?: string,
    targetPemakaianId?: string,
    rejectedResults?: RejectedWOLensaItem[]
): Promise<WOLensaHeader | null> {
    const username = customUsername || process.env.LENSA_USERNAME;
    const password = customPassword || process.env.LENSA_PASSWORD;
    if (!username || !password) {
        throw new Error('Akun Lensa tidak ditemukan. Pastikan ada akun Lensa yang terhubung.');
    }

    const cleanQuery = query.trim();
    if (!cleanQuery) return null;

    const { context, page, safeGoto, performLogin } = await setupContext(username, password);

    try {
        const url = `${LENSA_URL}/teknisi/wo-data?page=1&perpage=10&search=${encodeURIComponent(cleanQuery)}&orderBy=tanggal_update&orderDirection=desc`;
        actionLogger.info(
            `[searchSingleWOLensaHeader] Searching Lensa header for: '${cleanQuery}'`
        );
        const resp = await fetchPageJSON(page, url, performLogin, safeGoto);
        const items = (resp?.data || []) as Array<Record<string, unknown>>;
        if (items.length === 0) {
            actionLogger.info(`[searchSingleWOLensaHeader] No items returned for '${cleanQuery}'`);
            return null;
        }

        // Tangkap seluruh item REJECTED dari hasil pencarian jika array koleksi diberikan
        if (rejectedResults) {
            for (const item of items) {
                const woNo = item.wo_number?.toString() || null;
                if (isRejectedWONumber(woNo) && item.pemakaian_id) {
                    rejectedResults.push({
                        pemakaian_id: String(item.pemakaian_id),
                        wo_number: woNo,
                        nama_gudang: item.nama_gudang?.toString() || null,
                        nik_pemakai: item.nik_pemakai?.toString() || null,
                    });
                }
            }
        }

        const target = selectBestCandidateWOLensaHeader(items, cleanQuery, targetPemakaianId);
        if (!target) return null;

        const pemakaianId = String(target.pemakaian_id ?? '').trim();
        if (!pemakaianId || pemakaianId === 'undefined') return null;

        const rawDate = target.tanggal_update?.toString() || null;
        const parsedDate = parseLensaDate(rawDate);

        return {
            pemakaian_id: pemakaianId,
            gi_number: target.gi_number?.toString().trim() || null,
            nama_gudang: target.nama_gudang?.toString() || null,
            nik_pemakai: target.nik_pemakai?.toString() || null,
            tanggal_update: rawDate,
            formatted_date: parsedDate ? format(parsedDate, 'yyyy-MM-dd') : null,
            type: target.type?.toString() || 'assurance',
            wbs: target.wbs?.toString().trim() || null,
            wo_number: target.wo_number?.toString().trim() || null,
        };
    } catch (error) {
        if (isLensaAuthError(error)) {
            throw error;
        }
        actionLogger.error(
            `[searchSingleWOLensaHeader] Error searching header for '${cleanQuery}':`,
            error instanceof Error ? error : new Error(String(error))
        );
        return null;
    } finally {
        await context.close().catch(() => {});
    }
}

export interface MissingWOGiTarget {
    pemakaian_id: string;
    wo_number: string;
}

export interface MissingWOGiScrapeResult {
    updatedHeaders: WOLensaHeader[];
    rejectedHeaders: RejectedWOLensaItem[];
}

/**
 * Cek ulang metadata header WO di Lensa untuk daftar pemakaian yang gi_number-nya masih kosong.
 * Menggunakan satu shared BrowserContext per gudang lalu melakukan query /teknisi/wo-data per wo_number.
 */
export async function scrapeMissingWOGiHeaders(
    targets: MissingWOGiTarget[],
    customUsername?: string,
    customPassword?: string
): Promise<MissingWOGiScrapeResult> {
    if (targets.length === 0) {
        return { updatedHeaders: [], rejectedHeaders: [] };
    }

    const username = customUsername || process.env.LENSA_USERNAME;
    const password = customPassword || process.env.LENSA_PASSWORD;
    if (!username || !password) {
        throw new Error('LENSA_USERNAME or LENSA_PASSWORD is not set');
    }

    const { context, page, safeGoto, performLogin } = await setupContext(username, password);
    const updatedMap = new Map<string, WOLensaHeader>();
    const rejectedMap = new Map<string, RejectedWOLensaItem>();

    try {
        for (const itemTarget of targets) {
            const cleanWo = itemTarget.wo_number.trim();
            if (!cleanWo) continue;

            const url = `${LENSA_URL}/teknisi/wo-data?page=1&perpage=10&search=${encodeURIComponent(
                cleanWo
            )}&orderBy=tanggal_update&orderDirection=desc`;

            try {
                const resp = await fetchPageJSON(page, url, performLogin, safeGoto);
                const items = (resp?.data || []) as Array<Record<string, unknown>>;
                if (items.length === 0) continue;

                for (const item of items) {
                    const woNo = item.wo_number?.toString() || null;
                    if (isRejectedWONumber(woNo) && item.pemakaian_id) {
                        const rejPid = String(item.pemakaian_id).trim();
                        rejectedMap.set(rejPid, {
                            pemakaian_id: rejPid,
                            wo_number: woNo,
                            nama_gudang: item.nama_gudang?.toString() || null,
                            nik_pemakai: item.nik_pemakai?.toString() || null,
                        });
                    }
                }

                const best = selectBestCandidateWOLensaHeader(
                    items,
                    cleanWo,
                    String(itemTarget.pemakaian_id)
                );
                if (!best) continue;

                const pemakaianId = String(best.pemakaian_id ?? '').trim();
                const woNumber = best.wo_number?.toString().trim() || null;
                if (!pemakaianId || pemakaianId === 'undefined' || isRejectedWONumber(woNumber)) {
                    continue;
                }

                const giNumber = best.gi_number?.toString().trim() || null;
                if (!giNumber) continue;

                const rawDate = best.tanggal_update?.toString() || null;
                const parsedDate = parseLensaDate(rawDate);

                updatedMap.set(pemakaianId, {
                    pemakaian_id: pemakaianId,
                    gi_number: giNumber,
                    nama_gudang: best.nama_gudang?.toString() || null,
                    nik_pemakai: best.nik_pemakai?.toString() || null,
                    tanggal_update: rawDate,
                    formatted_date: parsedDate ? format(parsedDate, 'yyyy-MM-dd') : null,
                    type: best.type?.toString() || 'assurance',
                    wbs: best.wbs?.toString().trim() || null,
                    wo_number: woNumber,
                });
            } catch (err) {
                if (isLensaAuthError(err)) {
                    throw err;
                }
                actionLogger.warn(
                    `[scrapeMissingWOGiHeaders] Gagal cek GI WO ${cleanWo} (pemakaian_id=${itemTarget.pemakaian_id}):`,
                    {
                        error: err instanceof Error ? err.message : String(err),
                    }
                );
            }
        }

        return {
            updatedHeaders: Array.from(updatedMap.values()),
            rejectedHeaders: Array.from(rejectedMap.values()),
        };
    } finally {
        await context.close().catch(() => {});
    }
}

/**
 * Scrape detail material WO Lensa Ref per gudang (Phase 2):
 * - Menggunakan micro-pool 2 tab concurrent di dalam BrowserContext gudang.
 * - Tab di-reuse/dibuat ringan per item tanpa overhead login ulang.
 * - Tetap menyertakan fallback ke dokumen BAPB PDF jika tabel HTML kosong/gagal.
 */
export async function scrapeWOLensaDetails(
    headersToSync: { id: number; pemakaian_id: string; type?: string | null }[],
    customUsername?: string,
    customPassword?: string,
    concurrency: number = 5
) {
    const username = customUsername || process.env.LENSA_USERNAME;
    const password = customPassword || process.env.LENSA_PASSWORD;
    if (!username || !password)
        throw new Error('Akun Lensa tidak ditemukan. Silakan hubungkan akun Lensa Anda di profil.');

    const {
        context,
        page: authPage,
        performLogin,
        sessionKey,
    } = await setupContext(username, password);

    // Pastikan context terautentikasi
    if (authPage.url().includes('login')) {
        await performLogin(authPage);
    }
    await authPage.close().catch(() => {});

    const tryBapbPdfFallback = async (header: {
        id: number;
        pemakaian_id: string;
        type?: string | null;
    }) => {
        try {
            const candidateTypes = [header.type || 'assurance'];
            if (!candidateTypes.includes('assurance')) candidateTypes.push('assurance');
            if (!candidateTypes.includes('provisioning')) candidateTypes.push('provisioning');

            for (const docType of candidateTypes) {
                const bapbUrl = `${LENSA_URL}/pemakaian/document-bapb/${header.pemakaian_id}/${docType}`;
                actionLogger.info(
                    `Attempting fallback to BAPB PDF for WO ${header.pemakaian_id}: ${bapbUrl}`
                );
                const pdfResp = await context.request.get(bapbUrl, { timeout: 30000 });
                if (pdfResp.ok()) {
                    const pdfBuf = await pdfResp.body();
                    if (pdfBuf.length > 4 && pdfBuf.subarray(0, 5).toString('ascii') === '%PDF-') {
                        const parsed = parseBapbPdfBuffer(pdfBuf);
                        if (parsed.materials.length > 0) {
                            actionLogger.info(
                                `Successfully extracted ${parsed.materials.length} materials from BAPB PDF for WO ${header.pemakaian_id}`
                            );
                            return parsed.materials.map((m) => ({
                                'ID MATERIAL': m['ID MATERIAL'],
                                'NAMA MATERIAL': m['NAMA MATERIAL'],
                                SATUAN: m.SATUAN,
                                'QTY PEMAKAIAN': m['QTY PEMAKAIAN'],
                            }));
                        }
                    }
                }
            }
        } catch (pdfErr) {
            if (isLensaAuthError(pdfErr)) {
                throw pdfErr;
            }
            actionLogger.warn(`BAPB PDF fallback failed for pemakaian_id ${header.pemakaian_id}`, {
                error: pdfErr instanceof Error ? pdfErr.message : String(pdfErr),
            });
        }
        return [];
    };

    try {
        const results = await asyncPool(concurrency, headersToSync, async (header) => {
            touchBrowserLeaseActivity();
            const page = await withPromiseTimeout(
                context.newPage(),
                15_000,
                'context.newPage(woDetail)'
            );
            try {
                let materials: Record<string, string>[] = [];
                const detailUrl = `${LENSA_URL}/teknisi/detail-wo/${header.pemakaian_id}`;

                let htmlScrapeFailed = false;
                try {
                    await page.goto(detailUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

                    if (page.url().includes('login')) {
                        await redis.del(sessionKey);
                        await performLogin(page);
                        await page.goto(detailUrl, {
                            waitUntil: 'domcontentloaded',
                            timeout: 30000,
                        });
                        if (page.url().includes('login')) {
                            throw new Error(
                                'Sesi terputus saat scrap detail WO walau sudah relogin'
                            );
                        }
                    }

                    // Tunggu baris data tabel muncul atau indikator data kosong (mencegah silent empty array)
                    await Promise.race([
                        page.waitForSelector('table tbody tr td', {
                            state: 'attached',
                            timeout: 12000,
                        }),
                        page.waitForSelector(
                            '.dataTables_empty, .empty-state, text=/tidak ada data|no data/i',
                            { timeout: 12000 }
                        ),
                    ]).catch(() => null);

                    const tablesData = await withPromiseTimeout(
                        page.$$eval('table', (tables) => {
                            return tables.map((tableEl) => {
                                const rows = Array.from(tableEl.querySelectorAll('tr'));
                                if (rows.length === 0) return { type: 'unknown', data: [] };
                                const headers = Array.from(rows[0].querySelectorAll('th, td')).map(
                                    (th) => th.textContent?.trim() || ''
                                );
                                let type = 'unknown';
                                if (
                                    headers.includes('ID MATERIAL') ||
                                    headers.includes('NAMA MATERIAL')
                                ) {
                                    type = 'materials';
                                }
                                const data = rows
                                    .slice(1)
                                    .filter((row) => !row.classList.contains('dataTables_empty'))
                                    .map((row) => {
                                        const cells = Array.from(row.querySelectorAll('td')).map(
                                            (td) => td.textContent?.trim() || ''
                                        );
                                        const obj: Record<string, string> = {};
                                        headers.forEach((h, i) => {
                                            if (h) obj[h] = cells[i] || '';
                                        });
                                        return obj;
                                    });
                                return { type, data };
                            });
                        }),
                        15_000,
                        'page.$$eval(woDetail)'
                    );

                    materials = tablesData.find((t) => t.type === 'materials')?.data || [];
                } catch (_err) {
                    if (isLensaAuthError(_err)) {
                        throw _err;
                    }
                    htmlScrapeFailed = true;
                }

                // If HTML table did not yield materials (e.g. 500 error or page failure), fallback to BAPB PDF
                if (materials.length === 0 || htmlScrapeFailed) {
                    const fallbackMaterials = await tryBapbPdfFallback(header);
                    if (fallbackMaterials.length > 0) {
                        materials = fallbackMaterials;
                    }
                }

                return {
                    header_id: header.id,
                    pemakaian_id: header.pemakaian_id,
                    materials,
                };
            } catch (err) {
                if (isLensaAuthError(err)) {
                    throw err;
                }
                actionLogger.error(
                    `Failed to scrape detail for pemakaian_id ${header.pemakaian_id}:`,
                    err instanceof Error ? err : new Error(String(err))
                );
                return {
                    header_id: header.id,
                    pemakaian_id: header.pemakaian_id,
                    materials: [],
                };
            } finally {
                await page.close().catch(() => {});
            }
        });

        return results;
    } catch (error) {
        actionLogger.error(
            'WO Lensa Detail sync error:',
            error instanceof Error ? error : new Error(String(error))
        );
        throw error;
    } finally {
        await context.close();
    }
}
