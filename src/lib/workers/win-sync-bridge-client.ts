import { actionLogger } from '@/lib/logger';

export const WIN_SYNC_PROTOCOL_VERSION = 1;

export type WinSyncWorkerName = 'lensa' | 'kpro' | 'proactive';

export interface WinSyncBridgeHealth {
    configured: boolean;
    online: boolean;
    busy: boolean;
    hostname?: string;
    freeRamMb?: number;
    ramBudgetMb?: number;
    activeWorkers?: number;
    error?: string;
}

export interface WinSyncTelemetryMetrics {
    itemsExtracted: number;
    pagesFetched: number;
    bytesDownloaded: number;
    durationMs: number;
    concurrencyInitial: number;
    concurrencyPeak: number;
    concurrencyFinal: number;
    peakRssMb: number;
    errorsNonFatal: number;
}

export interface WinSyncWorkerEnvelope<TData = unknown> {
    ok: boolean;
    schemaVersion: number;
    jobId: string;
    worker: string;
    task: string;
    failbackRecommended: boolean;
    errorCode?: string | null;
    errorMessage?: string | null;
    metrics: WinSyncTelemetryMetrics;
    data: TData;
}

export class WinSyncBridgeError extends Error {
    readonly code: string;
    readonly failbackRecommended: boolean;

    constructor(code: string, message: string, failbackRecommended: boolean = true) {
        super(message);
        this.name = 'WinSyncBridgeError';
        this.code = code;
        this.failbackRecommended = failbackRecommended;
    }
}

export function getWinSyncBridgeConfig() {
    const url = (process.env.WIN_SYNC_BRIDGE_URL || '').trim().replace(/\/+$/, '');
    const token = (process.env.WIN_SYNC_BRIDGE_TOKEN || '').trim();
    const healthTimeoutMs = Math.max(
        500,
        Number(process.env.WIN_SYNC_BRIDGE_HEALTH_TIMEOUT_MS || 2_500) || 2_500
    );
    const runTimeoutMs = Math.max(
        10_000,
        Number(process.env.WIN_SYNC_BRIDGE_RUN_TIMEOUT_MS || 240_000) || 240_000
    );
    return { url, token, healthTimeoutMs, runTimeoutMs };
}

export function isWinSyncBridgeConfigured(): boolean {
    const { url, token } = getWinSyncBridgeConfig();
    return Boolean(url && token);
}

/** Memeriksa status kesehatan & anggaran 50% Free RAM Windows Sync Hub (`/health`). */
export async function checkWinSyncBridgeHealth(): Promise<WinSyncBridgeHealth> {
    const { url, token, healthTimeoutMs } = getWinSyncBridgeConfig();
    if (!url || !token) {
        return { configured: false, online: false, busy: false };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), healthTimeoutMs);

    try {
        const res = await fetch(`${url}/health`, {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${token}`,
            },
            cache: 'no-store',
            signal: controller.signal,
        });

        if (!res.ok) {
            const authRejected = res.status === 401 || res.status === 403;
            if (authRejected) {
                actionLogger.error(
                    `[WIN-SYNC] Token Windows Sync Hub ditolak (HTTP ${res.status}). Periksa WIN_SYNC_BRIDGE_TOKEN.`
                );
            }
            return {
                configured: true,
                online: false,
                busy: false,
                error: authRejected
                    ? `AUTH_REJECTED: HTTP ${res.status}`
                    : `HTTP ${res.status}`,
            };
        }

        const body = (await res.json()) as {
            ok?: boolean;
            hostname?: string;
            busy?: boolean;
            freeRamMb?: number;
            ramBudget50PctMb?: number;
            activeWorkers?: number;
            activeJobs?: number;
            ram?: {
                freeMb?: number;
                budget50PctFreeMb?: number;
            };
        };

        return {
            configured: true,
            online: Boolean(body.ok),
            busy: Boolean(body.busy ?? (body.activeJobs ?? 0) > 0),
            hostname: body.hostname,
            freeRamMb: body.ram?.freeMb ?? body.freeRamMb,
            ramBudgetMb: body.ram?.budget50PctFreeMb ?? body.ramBudget50PctMb,
            activeWorkers: body.activeWorkers ?? body.activeJobs,
        };
    } catch (err) {
        return {
            configured: true,
            online: false,
            busy: false,
            error: err instanceof Error ? err.message : String(err),
        };
    } finally {
        clearTimeout(timer);
    }
}

/** Mengirim perintah job on-demand ke Windows Sync Dispatcher (`POST /v1/run/:worker`). */
export async function dispatchWinSyncJob<TData>(params: {
    worker: WinSyncWorkerName;
    task: string;
    payload: Record<string, unknown>;
    timeoutMs?: number;
}): Promise<WinSyncWorkerEnvelope<TData>> {
    const { url, token, runTimeoutMs } = getWinSyncBridgeConfig();
    if (!url || !token) {
        throw new WinSyncBridgeError(
            'BRIDGE_NOT_CONFIGURED',
            'WIN_SYNC_BRIDGE_URL atau WIN_SYNC_BRIDGE_TOKEN belum diatur.',
            true
        );
    }

    const effectiveTimeoutMs = params.timeoutMs ?? runTimeoutMs;
    const timeoutSecs = Math.max(15, Math.ceil(effectiveTimeoutMs / 1000));
    // Give HTTP client +15s grace above worker timeoutSecs so Windows Hub can reap child processes
    // and return a structured WinSyncWorkerEnvelope with failbackRecommended before socket abort.
    const clientAbortMs = timeoutSecs * 1000 + 15_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), clientAbortMs);

    try {
        const res = await fetch(`${url}/v1/run/${params.worker}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
                task: params.task,
                payload: params.payload,
                timeoutSecs,
            }),
            cache: 'no-store',
            signal: controller.signal,
        });

        const rawText = await res.text();
        let envelope: WinSyncWorkerEnvelope<TData>;
        try {
            envelope = JSON.parse(rawText) as WinSyncWorkerEnvelope<TData>;
        } catch {
            throw new WinSyncBridgeError(
                'INVALID_RESPONSE',
                `Respon Windows Bridge bukan JSON valid (HTTP ${res.status}): ${rawText.slice(0, 200)}`,
                true
            );
        }

        if (!res.ok || !envelope.ok) {
            throw new WinSyncBridgeError(
                envelope.errorCode || `HTTP_${res.status}`,
                envelope.errorMessage || `Worker '${params.worker}' gagal (HTTP ${res.status})`,
                envelope.failbackRecommended ?? true
            );
        }

        return envelope;
    } catch (err) {
        if (err instanceof WinSyncBridgeError) {
            throw err;
        }
        throw new WinSyncBridgeError(
            'NETWORK_ERROR',
            err instanceof Error ? err.message : String(err),
            true
        );
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Orkestrator standar Primary Windows Rust Worker -> Automatic Failback Existing Worker.
 * Jika bridge tidak dikonfigurasi, offline (< 2.5s health check), atau worker gagal,
 * proses otomatis memanggil `fallbackFn()` tanpa menghentikan jadwal/service MTMS.
 */
export async function executeWithWinSyncFailback<T>(params: {
    worker: WinSyncWorkerName;
    task: string;
    label: string;
    winFn: () => Promise<{ result: T; metrics: WinSyncTelemetryMetrics }>;
    fallbackFn: () => Promise<T>;
}): Promise<T> {
    if (!isWinSyncBridgeConfigured()) {
        return params.fallbackFn();
    }

    const health = await checkWinSyncBridgeHealth();
    if (!health.online) {
        actionLogger.warn(
            `[WIN-SYNC][${params.label}] Windows Hub offline/tidak terjangkau (${health.error || 'unhealthy'}). Otomatis failback ke worker existing.`
        );
        return params.fallbackFn();
    }

    try {
        const { result, metrics } = await params.winFn();
        actionLogger.info(
            `[WIN-SYNC][${params.label}] Sukses via Windows Hub (${metrics.itemsExtracted} items, peakConcurrency=${metrics.concurrencyPeak}, duration=${metrics.durationMs}ms, rss=${metrics.peakRssMb.toFixed(1)}MB)`
        );
        return result;
    } catch (err) {
        if (err instanceof WinSyncBridgeError && !err.failbackRecommended) {
            throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        actionLogger.warn(
            `[WIN-SYNC][${params.label}] Eksekusi Windows Hub gagal (${msg}). Otomatis failback ke worker existing.`
        );
        return params.fallbackFn();
    }
}
