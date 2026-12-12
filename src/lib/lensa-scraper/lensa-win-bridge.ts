import { format } from 'date-fns';
import {
    KNOWN_MASTER_WAREHOUSE_NAMES,
} from '@/lib/warehouse-helper';
import {
    dispatchWinSyncJob,
    executeWithWinSyncFailback,
} from '@/lib/workers/win-sync-bridge-client';
import type { OutLensaHeader } from './lensa-out-scraper';
import type { StockTeknisiLensa } from './lensa-stock-scraper';
import { CUTOFF_DATE } from './lensa-wo-helpers';
import type {
    MissingWOGiScrapeResult,
    MissingWOGiTarget,
    RejectedWOLensaItem,
    WOLensaHeader,
} from './lensa-wo-scraper';

export interface LensaCredPair {
    username: string;
    password: string;
}

export interface LensaCandidateInput extends LensaCredPair {
    source?: string;
}

export interface WinIntechNikOutcome {
    nik: string;
    success: boolean;
    nik_teknisi: string;
    nama_teknisi: string;
    materials: StockTeknisiLensa['materials'];
    error?: string;
}

function resolveRequiredCreds(customUsername?: string, customPassword?: string): LensaCredPair {
    const username = (customUsername || process.env.LENSA_USERNAME || '').trim();
    const password = (customPassword || process.env.LENSA_PASSWORD || '').trim();
    if (!username || !password) {
        throw new Error('Akun Lensa tidak ditemukan. Pastikan ada akun Lensa yang terhubung.');
    }
    return { username, password };
}

function getLensaBaseUrl(): string {
    return (process.env.LENSA_URL || 'https://lensa-inventory.telkomakses.co.id')
        .trim()
        .replace(/\/+$/, '');
}

function getCutoffDateIso(): string {
    return format(CUTOFF_DATE, 'yyyy-MM-dd');
}

function getMasterWarehouseNames(): string[] {
    return Array.from(KNOWN_MASTER_WAREHOUSE_NAMES);
}

/** Out Lensa Headers: Windows Hub (AIMD parallel) -> auto-failback Playwright. */
export async function runOutHeadersWithWinFallback(
    params: {
        existingHeaderIds: string[];
        customUsername?: string;
        customPassword?: string;
        perpage?: number;
    },
    fallbackFn: () => Promise<OutLensaHeader[]>
): Promise<OutLensaHeader[]> {
    const creds = resolveRequiredCreds(params.customUsername, params.customPassword);
    return executeWithWinSyncFailback({
        worker: 'lensa',
        task: 'out',
        label: `Out-Headers[${creds.username}]`,
        winFn: async () => {
            const res = await dispatchWinSyncJob<{ headers: OutLensaHeader[] }>({
                worker: 'lensa',
                task: 'out',
                payload: {
                    mode: 'headers',
                    baseUrl: getLensaBaseUrl(),
                    username: creds.username,
                    password: creds.password,
                    existingIds: params.existingHeaderIds,
                    cutoffDate: getCutoffDateIso(),
                    masterWarehouses: getMasterWarehouseNames(),
                    perpage: params.perpage ?? 100,
                },
            });
            return { result: res.data.headers ?? [], metrics: res.metrics };
        },
        fallbackFn,
    });
}

/** Out Lensa Details: Windows Hub (AIMD >=16, <=50% RAM) -> auto-failback Playwright. */
export async function runOutDetailsWithWinFallback<
    TDetail extends {
        header_id: number;
        reservation_id: string;
        mitra: string | null;
        materials: Record<string, string>[];
    },
>(
    params: {
        headersToScrape: { id: number; reservation_id: string }[];
        customUsername?: string;
        customPassword?: string;
    },
    fallbackFn: () => Promise<TDetail[]>
): Promise<TDetail[]> {
    if (params.headersToScrape.length === 0) return [];
    const creds = resolveRequiredCreds(params.customUsername, params.customPassword);
    return executeWithWinSyncFailback({
        worker: 'lensa',
        task: 'out',
        label: `Out-Details[${creds.username}](n=${params.headersToScrape.length})`,
        winFn: async () => {
            const res = await dispatchWinSyncJob<{ details: TDetail[] }>({
                worker: 'lensa',
                task: 'out',
                payload: {
                    mode: 'details',
                    baseUrl: getLensaBaseUrl(),
                    username: creds.username,
                    password: creds.password,
                    targets: params.headersToScrape,
                },
            });
            return { result: res.data.details ?? [], metrics: res.metrics };
        },
        fallbackFn,
    });
}

/** Single Out Reservation lookup: Windows Hub -> auto-failback Playwright. */
export async function runReservationWithWinFallback<TRes>(
    params: {
        id: string;
        customUsername?: string;
        customPassword?: string;
    },
    fallbackFn: () => Promise<TRes>
): Promise<TRes> {
    const creds = resolveRequiredCreds(params.customUsername, params.customPassword);
    return executeWithWinSyncFailback({
        worker: 'lensa',
        task: 'out',
        label: `Out-Reservation[${params.id}]`,
        winFn: async () => {
            const res = await dispatchWinSyncJob<{
                listData: unknown;
                detailContent: unknown;
            }>({
                worker: 'lensa',
                task: 'out',
                payload: {
                    mode: 'reservation',
                    baseUrl: getLensaBaseUrl(),
                    username: creds.username,
                    password: creds.password,
                    reservationId: params.id,
                },
            });
            return {
                result: {
                    listData: res.data.listData,
                    detailContent: res.data.detailContent,
                } as TRes,
                metrics: res.metrics,
            };
        },
        fallbackFn,
    });
}

/** WO Lensa Headers (default + parallel prefix): Windows Hub -> auto-failback Playwright. */
export async function runWoHeadersWithWinFallback(
    params: {
        existingPemakaianIds: string[];
        customUsername?: string;
        customPassword?: string;
        perpage?: number;
        rejectedResults?: RejectedWOLensaItem[];
    },
    fallbackFn: () => Promise<WOLensaHeader[]>
): Promise<WOLensaHeader[]> {
    const creds = resolveRequiredCreds(params.customUsername, params.customPassword);
    return executeWithWinSyncFailback({
        worker: 'lensa',
        task: 'wo',
        label: `WO-Headers[${creds.username}]`,
        winFn: async () => {
            const res = await dispatchWinSyncJob<{
                headers: WOLensaHeader[];
                rejectedHeaders?: RejectedWOLensaItem[];
            }>({
                worker: 'lensa',
                task: 'wo',
                payload: {
                    mode: 'headers',
                    baseUrl: getLensaBaseUrl(),
                    username: creds.username,
                    password: creds.password,
                    existingIds: params.existingPemakaianIds,
                    cutoffDate: getCutoffDateIso(),
                    masterWarehouses: getMasterWarehouseNames(),
                    perpage: params.perpage ?? 100,
                },
            });
            if (params.rejectedResults && res.data.rejectedHeaders?.length) {
                params.rejectedResults.push(...res.data.rejectedHeaders);
            }
            return { result: res.data.headers ?? [], metrics: res.metrics };
        },
        fallbackFn,
    });
}

/** WO Lensa Nightly NIK sweep (parallel per NIK): Windows Hub -> auto-failback Playwright. */
export async function runWoNightlyWithWinFallback(
    params: {
        niks: string[];
        existingPemakaianIds: string[];
        customUsername?: string;
        customPassword?: string;
        perpage?: number;
        retryLimit?: number;
        rejectedResults?: RejectedWOLensaItem[];
    },
    fallbackFn: () => Promise<WOLensaHeader[]>
): Promise<WOLensaHeader[]> {
    if (params.niks.length === 0) return [];
    const creds = resolveRequiredCreds(params.customUsername, params.customPassword);
    return executeWithWinSyncFailback({
        worker: 'lensa',
        task: 'wo_nightly',
        label: `WO-Nightly[${creds.username}](niks=${params.niks.length})`,
        winFn: async () => {
            const res = await dispatchWinSyncJob<{
                headers: WOLensaHeader[];
                rejectedHeaders?: RejectedWOLensaItem[];
            }>({
                worker: 'lensa',
                task: 'wo_nightly',
                payload: {
                    baseUrl: getLensaBaseUrl(),
                    username: creds.username,
                    password: creds.password,
                    niks: params.niks,
                    existingIds: params.existingPemakaianIds,
                    cutoffDate: getCutoffDateIso(),
                    masterWarehouses: getMasterWarehouseNames(),
                    perpage: params.perpage ?? 100,
                    retryLimit: params.retryLimit ?? 3,
                },
            });
            if (params.rejectedResults && res.data.rejectedHeaders?.length) {
                params.rejectedResults.push(...res.data.rejectedHeaders);
            }
            return { result: res.data.headers ?? [], metrics: res.metrics };
        },
        fallbackFn,
    });
}

/** WO Single Header search: Windows Hub -> auto-failback Playwright. */
export async function runWoSearchSingleWithWinFallback(
    params: {
        query: string;
        customUsername?: string;
        customPassword?: string;
        targetPemakaianId?: string;
        rejectedResults?: RejectedWOLensaItem[];
    },
    fallbackFn: () => Promise<WOLensaHeader | null>
): Promise<WOLensaHeader | null> {
    if (!params.query.trim()) return null;
    const creds = resolveRequiredCreds(params.customUsername, params.customPassword);
    return executeWithWinSyncFailback({
        worker: 'lensa',
        task: 'wo',
        label: `WO-Search[${params.query.trim()}]`,
        winFn: async () => {
            const res = await dispatchWinSyncJob<{
                header: WOLensaHeader | null;
                rejectedHeaders?: RejectedWOLensaItem[];
            }>({
                worker: 'lensa',
                task: 'wo',
                payload: {
                    mode: 'search_single',
                    baseUrl: getLensaBaseUrl(),
                    username: creds.username,
                    password: creds.password,
                    query: params.query.trim(),
                    targetPemakaianId: params.targetPemakaianId,
                },
            });
            if (params.rejectedResults && res.data.rejectedHeaders?.length) {
                params.rejectedResults.push(...res.data.rejectedHeaders);
            }
            return { result: res.data.header ?? null, metrics: res.metrics };
        },
        fallbackFn,
    });
}

/** WO Missing GI Header Backfill (AIMD parallel): Windows Hub -> auto-failback Playwright. */
export async function runWoGiBackfillWithWinFallback(
    params: {
        targets: MissingWOGiTarget[];
        customUsername?: string;
        customPassword?: string;
    },
    fallbackFn: () => Promise<MissingWOGiScrapeResult>
): Promise<MissingWOGiScrapeResult> {
    if (params.targets.length === 0) return { updatedHeaders: [], rejectedHeaders: [] };
    const creds = resolveRequiredCreds(params.customUsername, params.customPassword);
    return executeWithWinSyncFailback({
        worker: 'lensa',
        task: 'wo',
        label: `WO-GI-Backfill[${creds.username}](n=${params.targets.length})`,
        winFn: async () => {
            const res = await dispatchWinSyncJob<MissingWOGiScrapeResult>({
                worker: 'lensa',
                task: 'wo',
                payload: {
                    mode: 'gi_backfill',
                    baseUrl: getLensaBaseUrl(),
                    username: creds.username,
                    password: creds.password,
                    giTargets: params.targets,
                },
            });
            return {
                result: {
                    updatedHeaders: res.data.updatedHeaders ?? [],
                    rejectedHeaders: res.data.rejectedHeaders ?? [],
                },
                metrics: res.metrics,
            };
        },
        fallbackFn,
    });
}

/** WO Lensa Details + BAPB PDF fallback (AIMD parallel >=16): Windows Hub -> auto-failback Playwright. */
export async function runWoDetailsWithWinFallback<
    TDetail extends {
        header_id: number;
        pemakaian_id: string;
        materials: Record<string, string>[];
    },
>(
    params: {
        headersToSync: { id: number; pemakaian_id: string; type?: string | null }[];
        customUsername?: string;
        customPassword?: string;
    },
    fallbackFn: () => Promise<TDetail[]>
): Promise<TDetail[]> {
    if (params.headersToSync.length === 0) return [];
    const creds = resolveRequiredCreds(params.customUsername, params.customPassword);
    return executeWithWinSyncFailback({
        worker: 'lensa',
        task: 'wo',
        label: `WO-Details[${creds.username}](n=${params.headersToSync.length})`,
        winFn: async () => {
            const res = await dispatchWinSyncJob<{ details: TDetail[] }>({
                worker: 'lensa',
                task: 'wo',
                payload: {
                    mode: 'details',
                    baseUrl: getLensaBaseUrl(),
                    username: creds.username,
                    password: creds.password,
                    targets: params.headersToSync,
                },
            });
            return { result: res.data.details ?? [], metrics: res.metrics };
        },
        fallbackFn,
    });
}

/** Single Intech Stock (1 NIK): Windows Hub -> auto-failback Playwright. */
export async function runIntechSingleWithWinFallback(
    params: {
        nik: string;
        customUsername?: string;
        customPassword?: string;
    },
    fallbackFn: () => Promise<StockTeknisiLensa>
): Promise<StockTeknisiLensa> {
    const creds = resolveRequiredCreds(params.customUsername, params.customPassword);
    return executeWithWinSyncFailback({
        worker: 'lensa',
        task: 'intech',
        label: `Intech-Single[${params.nik}]`,
        winFn: async () => {
            const res = await dispatchWinSyncJob<{ results: WinIntechNikOutcome[] }>({
                worker: 'lensa',
                task: 'intech',
                payload: {
                    baseUrl: getLensaBaseUrl(),
                    username: creds.username,
                    password: creds.password,
                    niks: [params.nik],
                },
            });
            const item = res.data.results?.[0];
            if (!item || !item.success) {
                throw new Error(item?.error || `Intech NIK ${params.nik} gagal di Windows Hub`);
            }
            return {
                result: {
                    nik_teknisi: item.nik_teknisi,
                    nama_teknisi: item.nama_teknisi,
                    materials: item.materials,
                },
                metrics: res.metrics,
            };
        },
        fallbackFn,
    });
}

/** Bulk Intech Stock (all NIKs of 1 warehouse in AIMD >10 parallel): Windows Hub -> returns null on offline/error to failback. */
export async function runIntechBatchWithWinFallback<T>(
    params: {
        warehouseName: string;
        candidates: LensaCandidateInput[];
        niks: string[];
        onWinSuccess: (results: WinIntechNikOutcome[], usedUsername: string | null) => Promise<T>;
    },
    fallbackFn: () => Promise<T>
): Promise<T> {
    if (params.niks.length === 0 || params.candidates.length === 0) {
        return fallbackFn();
    }
    return executeWithWinSyncFailback({
        worker: 'lensa',
        task: 'intech',
        label: `Intech-Batch[${params.warehouseName}](niks=${params.niks.length})`,
        winFn: async () => {
            const res = await dispatchWinSyncJob<{
                usedUsername?: string | null;
                results: WinIntechNikOutcome[];
            }>({
                worker: 'lensa',
                task: 'intech',
                payload: {
                    baseUrl: getLensaBaseUrl(),
                    candidates: params.candidates.map((c) => ({
                        username: c.username,
                        password: c.password,
                        source: c.source,
                    })),
                    niks: params.niks,
                },
            });
            const mapped = await params.onWinSuccess(
                res.data.results ?? [],
                res.data.usedUsername ?? null
            );
            return { result: mapped, metrics: res.metrics };
        },
        fallbackFn,
    });
}
