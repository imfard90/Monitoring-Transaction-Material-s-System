import { format } from 'date-fns';
import { actionLogger } from '@/lib/logger';
import { persistLensaAuthErrorSafe } from '@/lib/services/lensa-auth-status';
import { getMasterWarehouseAliasNames } from '@/lib/warehouse-alias.server';
import {
    dispatchWinSyncJob,
    executeWithWinSyncFailback,
    getWinSyncBridgeConfig,
    WinSyncBridgeError,
    type WinSyncWorkerEnvelope,
} from '@/lib/workers/win-sync-bridge-client';
import {
    classifyLensaLoginFailure,
    isLensaAccountLockedError,
    isLensaAuthError,
    recordLensaAuthFailure,
} from './lensa-auth-guard';
import {
    clearCachedLensaCookies,
    ensureLensaSessionCookies,
    type LensaCookieEntry,
    mergeRefreshedLensaCookies,
    saveCachedLensaCookies,
} from './lensa-browser';
import type { OutLensaHeader } from './lensa-out-scraper';
import type { StockTeknisiLensa } from './lensa-stock-scraper';
import { CUTOFF_DATE, getWOPrefixes } from './lensa-wo-helpers';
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

function toBridgeNumericId(rawId: number | string, fallback: number): number {
    const parsed = typeof rawId === 'number' ? rawId : Number(String(rawId).trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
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

interface WinCookieResponseShape {
    usedUsername?: string | null;
    updatedCookies?: Array<{
        name: string;
        value: string;
        domain?: string;
        path?: string;
    }>;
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

function toWireCookies(cookies: LensaCookieEntry[]) {
    return cookies.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
    }));
}

/**
 * Pola "MTMS Auth -> Windows Executor":
 * - Autentikasi Lensa dijalankan & di-cache oleh MTMS Playwright ke Redis (`lensa_session:<username>`).
 * - Windows Sync Hub hanya menerima cookies sesi (tanpa password plaintext melintas jaringan).
 * - Jika Windows melaporkan `LENSA_SESSION_EXPIRED`, MTMS refresh cookie 1x via Playwright lalu retry ke Windows.
 */
const WO_HEADERS_WIN_TIMEOUT_MS = 600_000;
const WO_NIGHTLY_WIN_TIMEOUT_MS = 720_000;
const WO_GI_BACKFILL_WIN_TIMEOUT_MS = 300_000;

async function dispatchLensaJobWithMtmsSession<TData>(params: {
    task: string;
    creds: LensaCredPair;
    sessionSource?: string;
    timeoutMs?: number;
    buildPayload: (wireCookies: ReturnType<typeof toWireCookies>) => Record<string, unknown>;
}): Promise<WinSyncWorkerEnvelope<TData & WinCookieResponseShape>> {
    const effectiveTimeoutMs =
        typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs)
            ? Math.max(params.timeoutMs, getWinSyncBridgeConfig().runTimeoutMs)
            : undefined;
    const sendWithCookies = async (cookies: LensaCookieEntry[]) =>
        dispatchWinSyncJob<TData & WinCookieResponseShape>({
            worker: 'lensa',
            task: params.task,
            timeoutMs: effectiveTimeoutMs,
            payload: {
                ...params.buildPayload(toWireCookies(cookies)),
                baseUrl: getLensaBaseUrl(),
                username: params.creds.username,
                sessionSource: params.sessionSource ?? 'mtms_cookie',
                cookies: toWireCookies(cookies),
            },
        });

    let activeCookies: LensaCookieEntry[];
    try {
        activeCookies = await ensureLensaSessionCookies(
            params.creds.username,
            params.creds.password
        );
    } catch (authErr) {
        if (isLensaAuthError(authErr)) {
            // Autentikasi Lensa gagal di Playwright MTMS sendiri: jangan failback ke Playwright ulang
            // untuk mencoba password yang sama (mencegah 2x-3x strike lockout di SSO).
            throw new WinSyncBridgeError(authErr.code, authErr.message, false);
        }
        throw authErr;
    }

    let env: WinSyncWorkerEnvelope<TData & WinCookieResponseShape>;

    try {
        env = await sendWithCookies(activeCookies);
    } catch (err) {
        if (err instanceof WinSyncBridgeError && err.code === 'LENSA_SESSION_EXPIRED') {
            actionLogger.warn(
                `[WIN-SYNC][Lensa] Cookie sesi ${params.creds.username} kedaluwarsa di Windows Hub; me-refresh via MTMS Playwright...`
            );
            await clearCachedLensaCookies(params.creds.username);
            try {
                activeCookies = await ensureLensaSessionCookies(
                    params.creds.username,
                    params.creds.password,
                    { forceRefresh: true }
                );
            } catch (authErr) {
                if (isLensaAuthError(authErr)) {
                    throw new WinSyncBridgeError(authErr.code, authErr.message, false);
                }
                throw authErr;
            }
            env = await sendWithCookies(activeCookies);
        } else if (
            err instanceof WinSyncBridgeError &&
            (err.code === 'LENSA_ACCOUNT_LOCKED' || err.code === 'LENSA_INVALID_CREDENTIALS')
        ) {
            const code =
                err.code === 'LENSA_ACCOUNT_LOCKED'
                    ? 'LENSA_ACCOUNT_LOCKED'
                    : classifyLensaLoginFailure(err.message);
            await Promise.all([
                recordLensaAuthFailure({
                    username: params.creds.username,
                    password: params.creds.password,
                    code,
                    message: err.message,
                }),
                persistLensaAuthErrorSafe({
                    username: params.creds.username,
                    password: params.creds.password,
                    code,
                    message: err.message,
                }),
            ]);
            throw err;
        } else {
            throw err;
        }
    }

    if (env.data.updatedCookies?.length) {
        const merged = mergeRefreshedLensaCookies(activeCookies, env.data.updatedCookies);
        await saveCachedLensaCookies(params.creds.username, merged);
    }

    return env;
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
            const masterWarehouses = await getMasterWarehouseAliasNames();
            const res = await dispatchLensaJobWithMtmsSession<{ headers: OutLensaHeader[] }>({
                task: 'out',
                creds,
                buildPayload: () => ({
                    mode: 'headers',
                    existingIds: params.existingHeaderIds,
                    cutoffDate: getCutoffDateIso(),
                    masterWarehouses,
                    perpage: params.perpage ?? 100,
                }),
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
        headersToScrape: { id: number | string; reservation_id: string }[];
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
            const res = await dispatchLensaJobWithMtmsSession<{ details: TDetail[] }>({
                task: 'out',
                creds,
                buildPayload: () => ({
                    mode: 'details',
                    targets: params.headersToScrape.map((t, idx) => ({
                        id: toBridgeNumericId(t.id, idx + 1),
                        reservationId: t.reservation_id,
                    })),
                }),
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
            const res = await dispatchLensaJobWithMtmsSession<{
                listData: unknown;
                detailContent: unknown;
            }>({
                task: 'out',
                creds,
                buildPayload: () => ({
                    mode: 'reservation',
                    reservationId: params.id,
                }),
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
            const masterWarehouses = await getMasterWarehouseAliasNames();
            const res = await dispatchLensaJobWithMtmsSession<{
                headers: WOLensaHeader[];
                rejectedHeaders?: RejectedWOLensaItem[];
            }>({
                task: 'wo',
                creds,
                timeoutMs: WO_HEADERS_WIN_TIMEOUT_MS,
                buildPayload: () => ({
                    mode: 'headers',
                    existingIds: params.existingPemakaianIds,
                    cutoffDate: getCutoffDateIso(),
                    prefixes: getWOPrefixes(CUTOFF_DATE),
                    masterWarehouses,
                    perpage: params.perpage ?? 100,
                }),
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
        signal?: AbortSignal;
    },
    fallbackFn: () => Promise<WOLensaHeader[]>
): Promise<WOLensaHeader[]> {
    if (params.signal?.aborted) {
        throw new Error('Sweep NIK WO Lensa dibatalkan karena melewati batas waktu.');
    }
    if (params.niks.length === 0) return [];
    const creds = resolveRequiredCreds(params.customUsername, params.customPassword);
    return executeWithWinSyncFailback({
        worker: 'lensa',
        task: 'wo_nightly',
        label: `WO-Nightly[${creds.username}](niks=${params.niks.length})`,
        winFn: async () => {
            const masterWarehouses = await getMasterWarehouseAliasNames();
            const res = await dispatchLensaJobWithMtmsSession<{
                headers: WOLensaHeader[];
                rejectedHeaders?: RejectedWOLensaItem[];
            }>({
                task: 'wo_nightly',
                creds,
                timeoutMs: WO_NIGHTLY_WIN_TIMEOUT_MS,
                buildPayload: () => ({
                    niks: params.niks,
                    existingIds: params.existingPemakaianIds,
                    cutoffDate: getCutoffDateIso(),
                    masterWarehouses,
                    perpage: params.perpage ?? 100,
                    retryLimit: params.retryLimit ?? 3,
                }),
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
            const res = await dispatchLensaJobWithMtmsSession<{
                header: WOLensaHeader | null;
                rejectedHeaders?: RejectedWOLensaItem[];
            }>({
                task: 'wo',
                creds,
                buildPayload: () => ({
                    mode: 'search_single',
                    query: params.query.trim(),
                    targetPemakaianId: params.targetPemakaianId,
                }),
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
            const res = await dispatchLensaJobWithMtmsSession<MissingWOGiScrapeResult>({
                task: 'wo',
                creds,
                timeoutMs: WO_GI_BACKFILL_WIN_TIMEOUT_MS,
                buildPayload: () => ({
                    mode: 'gi_backfill',
                    giTargets: params.targets.map((t) => ({
                        pemakaianId: t.pemakaian_id,
                        woNumber: t.wo_number,
                    })),
                }),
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
        headersToSync: { id: number | string; pemakaian_id: string; type?: string | null }[];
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
            const res = await dispatchLensaJobWithMtmsSession<{ details: TDetail[] }>({
                task: 'wo',
                creds,
                buildPayload: () => ({
                    mode: 'details',
                    targets: params.headersToSync.map((t, idx) => ({
                        id: toBridgeNumericId(t.id, idx + 1),
                        pemakaianId: t.pemakaian_id,
                        type: t.type ?? 'assurance',
                    })),
                }),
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
            const res = await dispatchLensaJobWithMtmsSession<{ results: WinIntechNikOutcome[] }>({
                task: 'intech',
                creds,
                buildPayload: () => ({
                    niks: [params.nik],
                }),
            });
            const item = res.data.results?.[0];
            if (!item?.success) {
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

/**
 * Bulk Intech Stock (all NIKs of 1 warehouse in AIMD >10 parallel):
 * MTMS mengotentikasi kandidat PIC pertama yang valid via Playwright Redis cache,
 * lalu mengirim cookie sesi ke Windows Hub untuk mengeksekusi seluruh NIK secara paralel.
 */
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
            let lastAuthErr: Error | null = null;
            const lockedUsernames = new Set<string>();
            for (const cand of params.candidates) {
                const cleanUser = cand.username.trim();
                if (lockedUsernames.has(cleanUser)) {
                    actionLogger.warn(
                        `[WIN-SYNC][Intech-Batch][${params.warehouseName}] Melewati kandidat ${cand.username} (${cand.source || 'pic'}) karena username tersebut terkunci.`
                    );
                    continue;
                }
                try {
                    const res = await dispatchLensaJobWithMtmsSession<{
                        usedUsername?: string | null;
                        results: WinIntechNikOutcome[];
                    }>({
                        task: 'intech',
                        creds: { username: cand.username, password: cand.password },
                        sessionSource: cand.source,
                        buildPayload: () => ({
                            niks: params.niks,
                        }),
                    });
                    const mapped = await params.onWinSuccess(
                        res.data.results ?? [],
                        res.data.usedUsername ?? cand.username
                    );
                    return { result: mapped, metrics: res.metrics };
                } catch (err) {
                    const normalized = err instanceof Error ? err : new Error(String(err));
                    const isCredOrSessionErr =
                        isLensaAuthError(err) ||
                        (err instanceof WinSyncBridgeError &&
                            (!err.failbackRecommended ||
                                err.code === 'LENSA_SESSION_EXPIRED' ||
                                err.code === 'LENSA_LOGIN_FAILED' ||
                                err.code === 'LENSA_INVALID_CREDENTIALS' ||
                                err.code === 'LENSA_ACCOUNT_LOCKED' ||
                                err.code === 'LENSA_AUTH_COOLDOWN'));

                    if (!isCredOrSessionErr) {
                        throw normalized;
                    }

                    lastAuthErr = normalized;
                    if (isLensaAccountLockedError(err)) {
                        lockedUsernames.add(cleanUser);
                    }
                    actionLogger.warn(
                        `[WIN-SYNC][Intech-Batch][${params.warehouseName}] Kandidat ${cand.username} (${cand.source || 'pic'}) gagal (${lastAuthErr.message}); mencoba kandidat berikutnya...`
                    );
                }
            }
            if (lastAuthErr instanceof WinSyncBridgeError) {
                throw lastAuthErr;
            }
            const errCode = isLensaAuthError(lastAuthErr) ? lastAuthErr.code : 'LENSA_LOGIN_FAILED';
            const shouldFailback = !isLensaAuthError(lastAuthErr);
            throw new WinSyncBridgeError(
                errCode,
                lastAuthErr?.message ||
                    `Seluruh kandidat Lensa untuk ${params.warehouseName} gagal autentikasi.`,
                shouldFailback
            );
        },
        fallbackFn,
    });
}
