import { actionLogger } from '@/lib/logger';
import { releaseOwnedLock } from '@/lib/redis-lock';
import { withPromiseTimeout } from '@/lib/utils/promise-timeout';
import type { WorkerJob } from '@/lib/workers/worker-client';

export const JOB_TIMEOUT_MS_BY_TYPE: Record<WorkerJob['type'], number> = {
    'scrape:out-lensa': 20 * 60 * 1000,
    'scrape:wo-lensa': 40 * 60 * 1000,
    'scrape:bulk-stock': 25 * 60 * 1000,
    'sync:sheets': 10 * 60 * 1000,
    'sync:scmt-nte': 15 * 60 * 1000,
};

export const JOB_LOCK_KEY_BY_TYPE: Partial<Record<WorkerJob['type'], string>> = {
    'scrape:out-lensa': 'lock:out_lensa_scrape',
    'scrape:wo-lensa': 'lock:wo_lensa_scrape',
    'scrape:bulk-stock': 'lock:bulk_stock_scrape',
};

export const WORKER_STALL_TIMEOUT_MS = 10 * 60 * 1000;
export const WORKER_MAX_ACTIVE_JOB_MS = 30 * 60 * 1000;

export interface RedisJobStore {
    set(key: string, value: string, secondsToken: 'EX', seconds: number): Promise<unknown>;
    del(key: string): Promise<unknown>;
    eval?: (script: string, numKeys: number, ...args: string[]) => Promise<unknown>;
}

export interface BrowserHealthSnapshotForWatchdog {
    connected: boolean;
    pid: number | null;
    contexts: number;
    activeOperations: number;
    oldestActiveLeaseAt: number | null;
    lastLeaseActivityAt: number | null;
}

export function isBrowserDependentJob(jobType: WorkerJob['type']): boolean {
    return jobType !== 'sync:scmt-nte' && jobType !== 'sync:sheets';
}

export async function runWorkerJobWithTimeout(params: {
    job: WorkerJob;
    run: () => Promise<void>;
    redisStore: RedisJobStore;
    closeBrowser: (force?: boolean) => Promise<void>;
    timeoutMs?: number;
}): Promise<{ timedOut: boolean; error?: string }> {
    const { job, run, redisStore, closeBrowser } = params;
    const timeoutMs = params.timeoutMs ?? JOB_TIMEOUT_MS_BY_TYPE[job.type];
    const requiresBrowser = isBrowserDependentJob(job.type);
    const lockKey = JOB_LOCK_KEY_BY_TYPE[job.type];

    try {
        await withPromiseTimeout(run(), timeoutMs, `worker-job:${job.type}(${job.id})`);
        return { timedOut: false };
    } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown worker error';
        const timedOut = message.startsWith(`Timeout (${timeoutMs}ms)`);

        actionLogger.error(
            `[MTMS-WORKER] Job ${job.id} (${job.type}) ${timedOut ? 'timed out' : 'failed'}:`,
            err instanceof Error ? err : new Error(message)
        );

        await redisStore
            .set(
                `job:${job.id}`,
                JSON.stringify({
                    status: 'error',
                    error: timedOut
                        ? `Job ${job.type} melebihi batas waktu (${Math.round(timeoutMs / 60000)} menit) dan dihentikan otomatis agar antrean tetap berjalan.`
                        : message,
                }),
                'EX',
                3600
            )
            .catch(() => {});

        if (timedOut && requiresBrowser) {
            await closeBrowser(true).catch(() => {});
        }

        return { timedOut, error: message };
    } finally {
        if (lockKey) {
            if (typeof redisStore.eval === 'function') {
                await releaseOwnedLock(lockKey, job.id, {
                    eval: redisStore.eval.bind(redisStore),
                }).catch(() => {});
            } else {
                await redisStore.del(lockKey).catch(() => {});
            }
        }
        if (requiresBrowser) {
            await closeBrowser(false).catch(() => {});
        }
    }
}

export async function detectAndRecoverStalledBrowser(params: {
    isJobActive: boolean;
    activeJobStartedAt: number | null;
    activeCronLabel: string | null;
    health: BrowserHealthSnapshotForWatchdog;
    closeBrowser: (force?: boolean) => Promise<void>;
    now?: number;
    stallTimeoutMs?: number;
    maxJobMs?: number;
}): Promise<'healthy_active' | 'recovered_stalled' | 'idle'> {
    const now = params.now ?? Date.now();
    const stallTimeoutMs = params.stallTimeoutMs ?? WORKER_STALL_TIMEOUT_MS;
    const maxJobMs = params.maxJobMs ?? WORKER_MAX_ACTIVE_JOB_MS;
    const { isJobActive, activeJobStartedAt, activeCronLabel, health, closeBrowser } = params;

    if (!isJobActive && !activeCronLabel && health.activeOperations === 0) {
        return 'idle';
    }

    const leaseAnchor = health.lastLeaseActivityAt ?? health.oldestActiveLeaseAt;
    const leaseElapsed = leaseAnchor ? now - leaseAnchor : 0;
    const jobElapsed = activeJobStartedAt ? now - activeJobStartedAt : 0;

    const browserStalled =
        health.activeOperations > 0 && leaseAnchor !== null && leaseElapsed >= stallTimeoutMs;
    const jobHardStalled = activeJobStartedAt !== null && jobElapsed >= maxJobMs;

    if (browserStalled || jobHardStalled) {
        actionLogger.warn(
            `[WATCHDOG] Terdeteksi proses scraping hang (ops=${health.activeOperations}, leaseIdleMs=${leaseElapsed}, jobElapsedMs=${jobElapsed}, cron=${activeCronLabel || 'none'}). Menutup paksa Chromium (pid=${health.pid ?? 'unknown'})...`
        );
        await closeBrowser(true).catch(() => {});
        return 'recovered_stalled';
    }

    return 'healthy_active';
}

export interface ActiveBrowserSlot {
    id: symbol;
    label: string;
    startedAt: number;
    maxDurationMs: number;
}

/**
 * In-memory single-slot tracker for browser-backed jobs in scraper-worker.
 * Claims the slot synchronously before any `await` (Redis lock / status check)
 * to eliminate check-then-act races between cron schedules and queued manual jobs.
 */
export function createBrowserSlotTracker() {
    const active = new Map<symbol, ActiveBrowserSlot>();

    return {
        isActive: () => active.size > 0,
        claim: (label: string, maxDurationMs: number): symbol | null => {
            if (active.size > 0) return null;
            const id = Symbol(label);
            active.set(id, { id, label, startedAt: Date.now(), maxDurationMs });
            return id;
        },
        release: (slotId: symbol | null | undefined) => {
            if (slotId) active.delete(slotId);
        },
        getTiming: () => {
            let startedAt: number | null = null;
            let maxDurationMs: number | undefined;
            for (const slot of active.values()) {
                if (startedAt === null || slot.startedAt < startedAt) {
                    startedAt = slot.startedAt;
                }
                if (maxDurationMs === undefined || slot.maxDurationMs > maxDurationMs) {
                    maxDurationMs = slot.maxDurationMs;
                }
            }
            return { startedAt, maxDurationMs };
        },
    };
}

/**
 * Creates a non-overlapping heartbeat timer whose `stop()` awaits any in-flight tick
 * before returning, preventing a stale heartbeat from recreating Redis state after cleanup.
 */
export function createCronHeartbeat(refreshFn: () => Promise<void>, intervalMs: number) {
    let stopped = false;
    let inFlight: Promise<void> | null = null;

    const timer = setInterval(() => {
        if (stopped || inFlight) return;
        inFlight = refreshFn()
            .catch(() => {})
            .finally(() => {
                inFlight = null;
            });
    }, intervalMs);
    timer.unref?.();

    return {
        stop: async () => {
            stopped = true;
            clearInterval(timer);
            if (inFlight) {
                await inFlight.catch(() => {});
            }
        },
    };
}
