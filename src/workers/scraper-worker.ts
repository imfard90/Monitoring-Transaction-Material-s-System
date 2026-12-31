import 'dotenv/config';
import cron from 'node-cron';
import { runWithWorkerRlsContext } from '@/lib/db/rls-context';
import {
    OTHER_STOCK_SYNC_LOCK_KEY,
    OTHER_STOCK_SYNC_LOCK_TTL_SECONDS,
    syncOtherStock,
} from '@/lib/google_ecosystem/sheets-stock-sync';
import {
    closeBrowser,
    getActiveOperationsCount,
    getLensaBrowserHealth,
    publishBrowserSnapshot,
    withPromiseTimeout,
} from '@/lib/lensa-scraper/lensa-scraper';
import { actionLogger } from '@/lib/logger';
import { redis } from '@/lib/redis';
import { acquireLock, releaseOwnedLock, withLock } from '@/lib/redis-lock';
import { scraperLogRepository } from '@/lib/repositories/scraper-log.repository';
import { bulkScrapeStockTeknisi } from '@/lib/services/bulk-stock-scraper';
import { clearCronRunning, getCronRunningStatus, setCronRunning } from '@/lib/services/cron-guard';
import { executeOutLensaScraping } from '@/lib/services/lensa-out-service';
import {
    executeNightlyWOLensaScrapingByNik,
    executeWOLensaScraping,
} from '@/lib/services/lensa-wo-service';
import {
    executeScmtNteSync,
    SCMT_NTE_SYNC_LOCK_KEY,
    SCMT_NTE_SYNC_LOCK_TTL_SECONDS,
} from '@/lib/services/scmt-sync/scmt-sync-service';
import {
    createBrowserSlotTracker,
    createCronHeartbeat,
    detectAndRecoverStalledBrowser,
    isBrowserDependentJob,
    JOB_LOCK_KEY_BY_TYPE,
    JOB_TIMEOUT_MS_BY_TYPE,
    runWorkerJobWithTimeout,
} from '@/lib/workers/scraper-job-runner';
import {
    WORKER_HEARTBEAT_KEY,
    WORKER_HEARTBEAT_TTL_SECONDS,
    WORKER_QUEUE_KEY,
    type WorkerJob,
} from '@/lib/workers/worker-client';

actionLogger.info('====================================================');
actionLogger.info('[MTMS-WORKER] Dedicated Background Worker Initializing');
actionLogger.info(`[MTMS-WORKER] Process ID: ${process.pid}`);
actionLogger.info(`[MTMS-WORKER] Node Env: ${process.env.NODE_ENV || 'development'}`);
actionLogger.info('====================================================');

// Cleanup any orphaned Playwright Chromium instances left by a previously killed/crashed worker
if (process.platform === 'linux') {
    import('node:child_process')
        .then(({ exec }) => {
            exec(
                'pkill -f "chrome-headless.*playwright_chromiumdev" 2>/dev/null || true',
                (err) => {
                    if (!err) {
                        actionLogger.info(
                            '[MTMS-WORKER] Orphaned Playwright Chromium processes cleaned up on startup.'
                        );
                    }
                }
            );
        })
        .catch(() => {});
}

// Cleanup any stale Redis scraper locks left behind by an abruptly killed previous worker
void Promise.all([
    redis.del('lock:bulk_stock_scrape'),
    redis.del('lock:out_lensa_scrape'),
    redis.del('lock:wo_lensa_scrape'),
    redis.del(OTHER_STOCK_SYNC_LOCK_KEY),
    redis.del(SCMT_NTE_SYNC_LOCK_KEY),
])
    .then(() => {
        actionLogger.info('[MTMS-WORKER] Stale Redis locks cleaned up on startup.');
    })
    .catch(() => {});

let isRunning = true;
const browserSlots = createBrowserSlotTracker();
let activeNonBrowserJobCount = 0;

const isBrowserJobActive = () => browserSlots.isActive();
const isAnyJobActive = () => browserSlots.isActive() || activeNonBrowserJobCount > 0;
const NIGHTLY_WO_JOB_TIMEOUT_MS = 45 * 60 * 1000;
const CRON_HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000;

// Dedicated Redis connection for blocking queue pops
const queueRedis = redis.duplicate();
queueRedis.on('error', (err) => {
    actionLogger.error(
        '[MTMS-WORKER] Queue Redis error:',
        err instanceof Error ? err : new Error(String(err))
    );
});

// ----------------------------------------------------
// 1. Heartbeat Management
// ----------------------------------------------------
const sendHeartbeat = async () => {
    try {
        await redis.set(
            WORKER_HEARTBEAT_KEY,
            JSON.stringify({
                pid: process.pid,
                timestamp: Date.now(),
                uptime: process.uptime(),
            }),
            'EX',
            WORKER_HEARTBEAT_TTL_SECONDS
        );
        // Refresh the browser snapshot alongside the heartbeat. The snapshot TTL
        // (30s) is shorter than the scrape interval, so it must be re-published
        // periodically or the web health endpoint would report "idle" while the
        // browser is actually running.
        await publishBrowserSnapshot();
    } catch (err) {
        actionLogger.warn('[MTMS-WORKER] Heartbeat failed:', {
            error: err instanceof Error ? err.message : String(err),
        });
    }
};

void sendHeartbeat();
const heartbeatInterval = setInterval(() => {
    if (isRunning) {
        void sendHeartbeat();
    }
}, 5000);

// ----------------------------------------------------
// 2. Cron Tasks Implementation
// ----------------------------------------------------
const schedules = [
    { time: '0 4 * * *', perpage: 100 }, // 04:00
    { time: '30 9 * * *', perpage: 20 }, // 09:30
    { time: '30 12 * * *', perpage: 20 }, // 12:30
    { time: '0 15 * * *', perpage: 20 }, // 15:00
    { time: '0 18 * * *', perpage: 20 }, // 18:00
    { time: '0 21 * * *', perpage: 100 }, // 21:00
    { time: '0 23 * * *', perpage: 100 }, // 23:00
];

const runScrapers = async (perpage: number) => {
    const combinedBudgetMs =
        JOB_TIMEOUT_MS_BY_TYPE['scrape:out-lensa'] + JOB_TIMEOUT_MS_BY_TYPE['scrape:wo-lensa'];
    const slotId = browserSlots.claim(`cron:out_wo_lensa(perpage=${perpage})`, combinedBudgetMs);
    if (!slotId) {
        actionLogger.warn(
            `[CRON] Jadwal Lensa (perpage=${perpage}) dilewati karena worker sedang memproses job aktif.`
        );
        return;
    }

    try {
        await setCronRunning('out_lensa', `Out & WO Lensa (perpage=${perpage})`);
        const outLock = await acquireLock('lock:out_lensa_scrape', 1800);
        if (outLock) {
            try {
                actionLogger.info(`[CRON] Running Lensa scrapers perpage=${perpage}...`);
                await withPromiseTimeout(
                    executeOutLensaScraping(perpage, 'system'),
                    JOB_TIMEOUT_MS_BY_TYPE['scrape:out-lensa'],
                    'cron:out_lensa'
                );
                actionLogger.info(`[CRON] Lensa scrapers perpage=${perpage} completed.`);
            } finally {
                await outLock.release();
            }
        } else {
            actionLogger.warn('[CRON] Out Lensa dilewati; lock:out_lensa_scrape masih aktif.');
        }

        const woLock = await acquireLock('lock:wo_lensa_scrape', 1800);
        if (woLock) {
            try {
                actionLogger.info('[CRON] Running WO Lensa scrapers...');
                await withPromiseTimeout(
                    executeWOLensaScraping(undefined, undefined, 'system'),
                    JOB_TIMEOUT_MS_BY_TYPE['scrape:wo-lensa'],
                    'cron:wo_lensa'
                );
                actionLogger.info('[CRON] WO Lensa scrapers completed.');
            } finally {
                await woLock.release();
            }
        } else {
            actionLogger.warn('[CRON] WO Lensa dilewati; lock:wo_lensa_scrape masih aktif.');
        }
    } catch (error) {
        actionLogger.error(
            '[CRON] Error during scheduled scraping:',
            error instanceof Error ? error : new Error(String(error))
        );
    } finally {
        await clearCronRunning();
        await closeBrowser().catch(() => {});
        browserSlots.release(slotId);
    }
};

const stockScrapeSchedules = [
    { time: '30 6 * * *', label: '06:30 WIB' },
    { time: '0 10 * * *', label: '10:00 WIB' },
    { time: '0 13 * * *', label: '13:00 WIB' },
    { time: '0 16 * * *', label: '16:00 WIB' },
    { time: '30 18 * * *', label: '18:30 WIB' },
    { time: '30 21 * * *', label: '21:30 WIB' },
    { time: '30 23 * * *', label: '23:30 WIB' },
];

const otherStockSchedules = [
    { time: '0 5 * * *', label: '05:00 WIB' },
    { time: '0 10 * * *', label: '10:00 WIB' },
    { time: '0 13 * * *', label: '13:00 WIB' },
    { time: '0 17 * * *', label: '17:00 WIB' },
    { time: '0 20 * * *', label: '20:00 WIB' },
];

const runBulkStockScraper = async (label: string, action: 'system' | 'manual' = 'system') => {
    const slotId = browserSlots.claim(
        `bulk_stock(${label})`,
        JOB_TIMEOUT_MS_BY_TYPE['scrape:bulk-stock']
    );
    if (!slotId) {
        actionLogger.warn(
            `[CRON] Bulk stock scraping (${label}) skipped; another browser scraping job is running.`
        );
        return;
    }

    const LOCK_KEY = 'lock:bulk_stock_scrape';
    const LOCK_TTL = 1800; // 30 minutes
    let lock: Awaited<ReturnType<typeof acquireLock>> = null;

    try {
        lock = await acquireLock(LOCK_KEY, LOCK_TTL);
        if (!lock) {
            actionLogger.warn(
                `[CRON] Bulk stock scraping (${label}) skipped; another scraping job is running.`
            );
            return;
        }

        if (action === 'system') {
            await setCronRunning('bulk_stock', `Bulk Stock Teknisi (${label})`);
        }

        actionLogger.info(`[CRON] Starting bulk technician stock scraping (${label})...`);
        const result = await bulkScrapeStockTeknisi();
        const resume = `${result.success} sukses, ${result.failed} gagal dari ${result.total} teknisi (${label})`;
        actionLogger.info(`[CRON] Bulk technician stock scraping (${label}) completed: ${resume}`);
        await scraperLogRepository
            .insertLog({
                scraper_type: 'stock_teknisi',
                action,
                resume_result: resume,
            })
            .catch((err) => {
                actionLogger.warn('[CRON] Gagal mencatat log scraper_cronjob_log:', err);
            });
    } catch (error) {
        actionLogger.error(
            `[CRON] Error during bulk stock scraping (${label}):`,
            error instanceof Error ? error : new Error(String(error))
        );
        await scraperLogRepository
            .insertLog({
                scraper_type: 'stock_teknisi',
                action,
                resume_result: `Gagal: ${error instanceof Error ? error.message : String(error)}`,
            })
            .catch((err) => {
                actionLogger.warn('[CRON] Gagal mencatat log scraper_cronjob_log:', err);
            });
    } finally {
        if (lock) {
            if (action === 'system') {
                await clearCronRunning();
            }
            await lock.release();
            await closeBrowser().catch(() => {});
        }
        browserSlots.release(slotId);
    }
};

const runLockedStockSync = async (context: string): Promise<boolean> => {
    const lock = await acquireLock(OTHER_STOCK_SYNC_LOCK_KEY, OTHER_STOCK_SYNC_LOCK_TTL_SECONDS);
    if (!lock) {
        actionLogger.warn(`[${context}] Sheets stock sync skipped; another sync is running.`);
        return false;
    }

    try {
        await syncOtherStock();
        return true;
    } finally {
        await lock.release();
    }
};

const runWithRetry = async (
    context: string,
    maxAttempts = 3,
    action: 'system' | 'manual' = 'system'
): Promise<void> => {
    const delaysMs = [30_000, 60_000];
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const completed = await runLockedStockSync(context);
            if (!completed) throw new Error('Another stock sync currently holds the lock.');
            const resume = `Sukses sinkronisasi Google Sheets (${context})`;
            actionLogger.info(
                `[${context}] Sheets stock sync succeeded (attempt ${attempt}/${maxAttempts}).`
            );
            await scraperLogRepository
                .insertLog({
                    scraper_type: 'other_stock',
                    action,
                    resume_result: resume,
                })
                .catch((err) => {
                    actionLogger.warn('[CRON] Gagal mencatat scraper_cronjob_log:', err);
                });
            return;
        } catch (err) {
            actionLogger.error(
                `[${context}] Sheets stock sync attempt ${attempt}/${maxAttempts} failed:`,
                err instanceof Error ? err : new Error(String(err))
            );
            if (attempt < maxAttempts) {
                const delayMs = delaysMs[Math.min(attempt - 1, delaysMs.length - 1)];
                actionLogger.info(`[${context}] Retrying Sheets stock sync in ${delayMs / 1000}s.`);
                await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
            }
        }
    }
    actionLogger.error(`[${context}] All ${maxAttempts} Sheets sync attempts failed.`);
    await scraperLogRepository
        .insertLog({
            scraper_type: 'other_stock',
            action,
            resume_result: `Gagal: Semua ${maxAttempts} percobaan sinkronisasi Sheets gagal (${context})`,
        })
        .catch((err) => {
            actionLogger.warn('[CRON] Gagal mencatat scraper_cronjob_log:', err);
        });
};

const runNightlyWOLensaNikScraper = async (action: 'system' | 'manual' = 'system') => {
    const slotId = browserSlots.claim('wo_lensa_nightly', NIGHTLY_WO_JOB_TIMEOUT_MS);
    if (!slotId) {
        actionLogger.warn(
            '[CRON] Nightly WO Lensa scraping skipped; another browser scraping job is running.'
        );
        return;
    }

    const LOCK_KEY = 'lock:wo_lensa_nightly_scrape';
    const LOCK_TTL = 3600; // 1 jam TTL
    let lock: Awaited<ReturnType<typeof acquireLock>> = null;
    let cronHeartbeat: ReturnType<typeof createCronHeartbeat> | null = null;
    let timedOut = false;
    const abortController = new AbortController();

    try {
        lock = await acquireLock(LOCK_KEY, LOCK_TTL);
        if (!lock) {
            actionLogger.warn(
                '[CRON] Nightly WO Lensa scraping skipped; another scraping job is running.'
            );
            return;
        }

        if (action === 'system') {
            await setCronRunning('wo_lensa_nightly', 'Nightly WO Lensa Deep Sweep');
            cronHeartbeat = createCronHeartbeat(
                () => setCronRunning('wo_lensa_nightly', 'Nightly WO Lensa Deep Sweep'),
                CRON_HEARTBEAT_INTERVAL_MS
            );
        }

        actionLogger.info(
            '[CRON] Starting WO Lensa deep sweep by technician NIK (22:30 / 02:00 WIB)...'
        );
        const outcome = await withPromiseTimeout(
            executeNightlyWOLensaScrapingByNik(action, { signal: abortController.signal }),
            NIGHTLY_WO_JOB_TIMEOUT_MS,
            'cron:wo_lensa_nightly'
        );
        actionLogger.info(`[CRON] WO Lensa deep sweep completed: ${outcome.message}`);
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        timedOut = msg.startsWith('Timeout (');
        if (timedOut) {
            abortController.abort(new Error(msg));
        }
        actionLogger.error(
            '[CRON] Error during WO Lensa deep sweep scraping:',
            error instanceof Error ? error : new Error(String(error))
        );
    } finally {
        if (cronHeartbeat) {
            await cronHeartbeat.stop();
        }
        if (lock) {
            if (action === 'system') {
                await clearCronRunning();
            }
            await lock.release();
            await closeBrowser(timedOut).catch(() => {});
        }
        browserSlots.release(slotId);
    }
};

// ----------------------------------------------------
// 3. Register Scheduled Crons
// ----------------------------------------------------
// Sinkronisasi NTE SCMT (09:00, 13:00, 16:00, 18:00, 20:00 incremental + 23:00 full_enrich WIB)
const scmtNteSchedules: Array<{
    time: string;
    label: string;
    mode: 'incremental' | 'full_enrich';
}> = [
    { time: '0 9 * * *', label: '09:00 WIB', mode: 'incremental' },
    { time: '0 13 * * *', label: '13:00 WIB', mode: 'incremental' },
    { time: '0 16 * * *', label: '16:00 WIB', mode: 'incremental' },
    { time: '0 18 * * *', label: '18:00 WIB', mode: 'incremental' },
    { time: '0 20 * * *', label: '20:00 WIB', mode: 'incremental' },
    { time: '0 23 * * *', label: '23:00 WIB', mode: 'full_enrich' },
];

const runScheduledScmtNteSync = async (label: string, mode: 'incremental' | 'full_enrich') => {
    activeNonBrowserJobCount++;
    try {
        const locked = await withLock(
            SCMT_NTE_SYNC_LOCK_KEY,
            SCMT_NTE_SYNC_LOCK_TTL_SECONDS,
            async () =>
                executeScmtNteSync({
                    mode,
                    action: 'system',
                    triggeredBy: 'system',
                })
        );
        if (!locked.acquired) {
            actionLogger.warn(
                `[CRON] SCMT NTE sync (${label}, ${mode}) skipped; another sync holds lock.`
            );
            return;
        }
        if (locked.result.skipped) {
            return;
        }
        if (locked.result.ok) {
            actionLogger.info(
                `[CRON] SCMT NTE sync (${label}, ${mode}) done: +${locked.result.insertedSn} ins, ${locked.result.updatedSn} upd.`
            );
        } else {
            actionLogger.warn(
                `[CRON] SCMT NTE sync (${label}, ${mode}) failed: ${locked.result.errorCode ?? 'ERROR'} ${locked.result.errorMessage ?? ''}`
            );
        }
    } catch (error) {
        actionLogger.error(
            `[CRON] Unexpected error during SCMT NTE sync (${label}):`,
            error instanceof Error ? error : new Error(String(error))
        );
    } finally {
        activeNonBrowserJobCount = Math.max(0, activeNonBrowserJobCount - 1);
    }
};

for (const schedule of scmtNteSchedules) {
    cron.schedule(
        schedule.time,
        () =>
            void runWithWorkerRlsContext(
                () => runScheduledScmtNteSync(schedule.label, schedule.mode),
                'scraper-cron-scmt-nte'
            ),
        {
            timezone: 'Asia/Jakarta',
        }
    );
}

// Deep Sweep WO Lensa by technician NIK at 22:30 WIB (10:30 malam) & 02:00 WIB
const deepSweepWOLensaSchedules = [
    { time: '30 22 * * *', label: '22:30 WIB' },
    { time: '0 2 * * *', label: '02:00 WIB' },
];
for (const schedule of deepSweepWOLensaSchedules) {
    cron.schedule(
        schedule.time,
        () =>
            void runWithWorkerRlsContext(
                () => runNightlyWOLensaNikScraper(),
                'scraper-cron-wo-nightly'
            ),
        {
            timezone: 'Asia/Jakarta',
        }
    );
}
for (const schedule of schedules) {
    cron.schedule(
        schedule.time,
        () =>
            void runWithWorkerRlsContext(() => runScrapers(schedule.perpage), 'scraper-cron-lensa'),
        {
            timezone: 'Asia/Jakarta',
        }
    );
}

for (const schedule of stockScrapeSchedules) {
    cron.schedule(
        schedule.time,
        () =>
            void runWithWorkerRlsContext(
                () => runBulkStockScraper(schedule.label),
                'scraper-cron-bulk-stock'
            ),
        {
            timezone: 'Asia/Jakarta',
        }
    );
}

for (const schedule of otherStockSchedules) {
    cron.schedule(
        schedule.time,
        () =>
            void runWithWorkerRlsContext(
                () => runWithRetry(`CRON ${schedule.label}`),
                'scraper-cron-sheets'
            ),
        {
            timezone: 'Asia/Jakarta',
        }
    );
}

actionLogger.info('[CRON] Registered all cron schedules in Asia/Jakarta timezone.');

// Startup Google Sheets sync
void runWithWorkerRlsContext(() => runWithRetry('STARTUP'), 'scraper-startup');

// ----------------------------------------------------
// 4. Job Queue Processor (Manual Triggers from Web)
// ----------------------------------------------------
const handleWorkerJob = async (job: WorkerJob) => {
    const requiresBrowser = isBrowserDependentJob(job.type);
    const lockKey = JOB_LOCK_KEY_BY_TYPE[job.type];
    let slotId: symbol | null = null;

    if (requiresBrowser) {
        slotId = browserSlots.claim(`job:${job.type}(${job.id})`, JOB_TIMEOUT_MS_BY_TYPE[job.type]);
        const activeCron = slotId ? await getCronRunningStatus() : null;
        if (!slotId || activeCron) {
            browserSlots.release(slotId);
            const reason = activeCron?.label ?? 'job Lensa in-process lain';
            actionLogger.warn(
                `[MTMS-WORKER] Job ${job.id} ditolak karena proses aktif sedang berjalan: ${reason}`
            );
            await redis.set(
                `job:${job.id}`,
                JSON.stringify({
                    status: 'error',
                    error: `Scraping manual dibatalkan karena cronjob (${reason}) sedang berjalan. Silakan coba lagi setelah proses selesai.`,
                }),
                'EX',
                3600
            );
            if (lockKey) {
                await releaseOwnedLock(lockKey, job.id).catch(() => {});
            }
            return;
        }
    } else {
        activeNonBrowserJobCount++;
    }
    actionLogger.info(`[MTMS-WORKER] Executing job: ${job.id} (${job.type})`);

    try {
        await runWorkerJobWithTimeout({
            job,
            redisStore: redis,
            closeBrowser,
            run: async () => {
                switch (job.type) {
                    case 'scrape:out-lensa': {
                        await redis.set(
                            `job:${job.id}`,
                            JSON.stringify({
                                status: 'running',
                                message: 'Scraping Out Lensa berjalan...',
                            }),
                            'EX',
                            3600
                        );
                        const result = await executeOutLensaScraping(job.perpage, 'manual');
                        if (result.success) {
                            await redis.set(
                                `job:${job.id}`,
                                JSON.stringify({ status: 'success', data: result }),
                                'EX',
                                3600
                            );
                        } else {
                            await redis.set(
                                `job:${job.id}`,
                                JSON.stringify({ status: 'error', error: result.error }),
                                'EX',
                                3600
                            );
                        }
                        break;
                    }

                    case 'scrape:wo-lensa': {
                        await redis.set(
                            `job:${job.id}`,
                            JSON.stringify({
                                status: 'running',
                                message: 'Scraping WO Lensa berjalan...',
                            }),
                            'EX',
                            3600
                        );
                        const result = await executeWOLensaScraping(
                            job.perpage,
                            job.fullLoop ?? true,
                            'manual'
                        );
                        if (result.success) {
                            await redis.set(
                                `job:${job.id}`,
                                JSON.stringify({ status: 'success', data: result }),
                                'EX',
                                3600
                            );
                        } else {
                            await redis.set(
                                `job:${job.id}`,
                                JSON.stringify({ status: 'error', error: result.message }),
                                'EX',
                                3600
                            );
                        }
                        break;
                    }

                    case 'scrape:bulk-stock': {
                        await redis.set(
                            `job:${job.id}`,
                            JSON.stringify({
                                status: 'running',
                                message: 'Memulai scraping seluruh stok teknisi...',
                            }),
                            'EX',
                            3600
                        );

                        const result = await bulkScrapeStockTeknisi({
                            warehouseId: job.warehouseId,
                            onProgress: async (prog) => {
                                await redis.set(
                                    `job:${job.id}`,
                                    JSON.stringify({
                                        status: 'running',
                                        processed: prog.processed,
                                        total: prog.total,
                                        message: `Memproses ${prog.processed}/${prog.total} teknisi (${prog.success} sukses, ${prog.failed} gagal)...`,
                                    }),
                                    'EX',
                                    3600
                                );
                            },
                        });

                        const resume = `${result.success} sukses, ${result.failed} gagal dari ${result.total} teknisi (Manual)`;
                        await scraperLogRepository
                            .insertLog({
                                scraper_type: 'stock_teknisi',
                                action: 'manual',
                                resume_result: resume,
                            })
                            .catch((err) => {
                                actionLogger.warn(
                                    '[WORKER] Gagal mencatat log scraper_cronjob_log:',
                                    err
                                );
                            });

                        await redis.set(
                            `job:${job.id}`,
                            JSON.stringify({
                                status: 'success',
                                data: result,
                                message: `Scraper selesai: ${result.total} teknisi diproses (${result.success} berhasil, ${result.failed} gagal)`,
                            }),
                            'EX',
                            3600
                        );
                        break;
                    }

                    case 'sync:sheets': {
                        await redis.set(
                            `job:${job.id}`,
                            JSON.stringify({
                                status: 'running',
                                message: 'Sinkronisasi Google Sheets...',
                            }),
                            'EX',
                            3600
                        );
                        await runWithRetry(job.context || 'JOB', 3, 'manual');
                        await redis.set(
                            `job:${job.id}`,
                            JSON.stringify({
                                status: 'success',
                                message: 'Sinkronisasi Sheets berhasil',
                            }),
                            'EX',
                            3600
                        );
                        break;
                    }

                    case 'sync:scmt-nte': {
                        const mode = job.mode ?? 'incremental';
                        const triggeredBy = job.triggeredBy || 'manual';
                        await redis.set(
                            `job:${job.id}`,
                            JSON.stringify({
                                status: 'running',
                                message: 'Menyiapkan sinkronisasi SCMT NTE...',
                            }),
                            'EX',
                            3600
                        );

                        const locked = await withLock(
                            SCMT_NTE_SYNC_LOCK_KEY,
                            SCMT_NTE_SYNC_LOCK_TTL_SECONDS,
                            async () =>
                                executeScmtNteSync({
                                    mode,
                                    action: 'manual',
                                    triggeredBy,
                                    onProgress: async (message) => {
                                        await redis.set(
                                            `job:${job.id}`,
                                            JSON.stringify({ status: 'running', message }),
                                            'EX',
                                            3600
                                        );
                                    },
                                })
                        );

                        if (!locked.acquired) {
                            await redis.set(
                                `job:${job.id}`,
                                JSON.stringify({
                                    status: 'error',
                                    error: 'Sinkronisasi SCMT NTE sedang berjalan oleh proses lain. Silakan tunggu hingga selesai.',
                                }),
                                'EX',
                                3600
                            );
                            break;
                        }

                        const result = locked.result;
                        if (result.ok) {
                            await redis.set(
                                `job:${job.id}`,
                                JSON.stringify({
                                    status: 'success',
                                    message: `Sync selesai (${result.warehouses} gudang): +${result.insertedSn} SN baru, ${result.updatedSn} diperbarui, ${result.touchedSn} tetap, +${result.newLogItems} log baru.`,
                                    data: {
                                        mode: result.mode,
                                        insertedSn: result.insertedSn,
                                        updatedSn: result.updatedSn,
                                        touchedSn: result.touchedSn,
                                        newLogItems: result.newLogItems,
                                        warehouses: result.warehouses,
                                    },
                                }),
                                'EX',
                                3600
                            );
                        } else {
                            await redis.set(
                                `job:${job.id}`,
                                JSON.stringify({
                                    status: 'error',
                                    authExpired: result.authExpired,
                                    error: result.errorMessage || 'Sinkronisasi SCMT gagal.',
                                }),
                                'EX',
                                3600
                            );
                        }
                        break;
                    }
                }
            },
        });
    } finally {
        if (requiresBrowser) {
            browserSlots.release(slotId);
        } else {
            activeNonBrowserJobCount = Math.max(0, activeNonBrowserJobCount - 1);
        }
    }
};

const processQueue = async () => {
    while (isRunning) {
        try {
            // Wait up to 2 seconds for a job
            const result = await queueRedis.brpop(WORKER_QUEUE_KEY, 2);
            if (result && result.length === 2) {
                const jobData = result[1];
                try {
                    const parsedJob = JSON.parse(jobData) as WorkerJob;
                    await runWithWorkerRlsContext(
                        () => handleWorkerJob(parsedJob),
                        `scraper-job:${parsedJob.type}`
                    );
                } catch (parseErr) {
                    actionLogger.error(
                        '[MTMS-WORKER] Invalid JSON in job queue:',
                        parseErr instanceof Error ? parseErr : new Error(String(parseErr))
                    );
                }
            }
        } catch (err) {
            if (isRunning) {
                actionLogger.error(
                    '[MTMS-WORKER] Error while popping from queue:',
                    err instanceof Error ? err : new Error(String(err))
                );
                await new Promise((resolve) => setTimeout(resolve, 1000));
            }
        }
    }
};

void processQueue();

// ----------------------------------------------------
// 5. Self-Healing Process Watchdog (Setiap 10 Menit)
// ----------------------------------------------------
const WATCHDOG_INTERVAL_MS = 10 * 60 * 1000;
const runWatchdog = async () => {
    try {
        const activeCron = await getCronRunningStatus();
        const health = getLensaBrowserHealth();
        const activeOps = getActiveOperationsCount();

        const { startedAt, maxDurationMs } = browserSlots.getTiming();
        const watchdogState = await detectAndRecoverStalledBrowser({
            isJobActive: isBrowserJobActive(),
            activeJobStartedAt: startedAt,
            activeCronLabel: activeCron?.label ?? null,
            health,
            closeBrowser,
            maxJobMs:
                maxDurationMs ??
                (activeCron?.label?.includes('Nightly WO Lensa Deep Sweep')
                    ? NIGHTLY_WO_JOB_TIMEOUT_MS
                    : undefined),
        });

        if (watchdogState === 'healthy_active') {
            actionLogger.info(
                `[WATCHDOG] Sistem sedang aktif (job=${isBrowserJobActive()}, cron=${activeCron?.label || 'none'}, ops=${activeOps}). Watchdog lewati.`
            );
            return;
        }

        if (watchdogState === 'recovered_stalled') {
            return;
        }

        // Jika sistem idle tapi di Linux ada orphan process Chromium.
        // Gunakan execFile langsung (tanpa `/bin/sh -c`) agar argumen pgrep tidak match dirinya sendiri.
        if (!health.connected && health.pid === null && process.platform === 'linux') {
            const { execFile } = await import('node:child_process');
            execFile('pgrep', ['-f', 'chrome-headless|ms-playwright.*chrome'], (err, stdout) => {
                if (err) {
                    // pgrep keluar dengan code 1 saat tidak ada proses Chromium aktif (kondisi idle normal)
                    return;
                }
                const pids = stdout
                    .trim()
                    .split(/\s+/)
                    .filter((pid) => /^\d+$/.test(pid) && pid !== String(process.pid));
                if (pids.length > 0) {
                    actionLogger.warn(
                        `[WATCHDOG] Ditemukan ${pids.length} proses Chromium orphan saat sistem idle. Membersihkan...`
                    );
                    execFile('pkill', ['-f', 'chrome-headless|ms-playwright.*chrome'], () => {});
                }
            });
        }
    } catch (watchdogErr) {
        actionLogger.warn('[WATCHDOG] Error saat pemeriksaan watchdog:', {
            error: watchdogErr instanceof Error ? watchdogErr.message : String(watchdogErr),
        });
    }
};

const watchdogInterval = setInterval(() => {
    if (isRunning) {
        void runWatchdog();
    }
}, WATCHDOG_INTERVAL_MS);

// ----------------------------------------------------
// 6. Graceful Shutdown
// ----------------------------------------------------
const gracefulShutdown = async (signal: string) => {
    actionLogger.info(`[MTMS-WORKER] Received ${signal}. Starting graceful shutdown...`);
    isRunning = false;
    clearInterval(heartbeatInterval);
    clearInterval(watchdogInterval);

    try {
        // Wait up to 25 seconds if a job is currently active
        const startWait = Date.now();
        while (isAnyJobActive() && Date.now() - startWait < 25000) {
            actionLogger.info('[MTMS-WORKER] Waiting for active job to complete...');
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }

        // Capture the Chromium PID *before* closing the browser — `closeBrowser()`
        // clears the in-process reference, so reading it afterwards yields null.
        const browserPid = getLensaBrowserHealth().pid;

        // `closeBrowser()` closes the browser connection and then calls
        // `server.kill()`, which terminates the whole Chromium process tree.
        await closeBrowser().catch(() => {});
        await Promise.all([
            redis.del('lock:bulk_stock_scrape'),
            redis.del('lock:out_lensa_scrape'),
            redis.del('lock:wo_lensa_scrape'),
            redis.del(OTHER_STOCK_SYNC_LOCK_KEY),
            redis.del(SCMT_NTE_SYNC_LOCK_KEY),
            redis.del(WORKER_HEARTBEAT_KEY),
        ]).catch(() => {});
        await queueRedis.quit().catch(() => {});
        await redis.quit().catch(() => {});

        // Safety net for a Chromium that survived the graceful close (e.g. the
        // process ignored SIGTERM). Targeted PID kill only — a broad
        // `pkill -f chrome` would also terminate Chromium instances owned by
        // other services running on the same host.
        if (browserPid) {
            try {
                process.kill(browserPid, 'SIGKILL');
                if (process.platform === 'linux' || process.platform === 'darwin') {
                    const { exec } = await import('node:child_process');
                    exec(`pkill -P ${browserPid} 2>/dev/null || true`);
                }
                actionLogger.info(`[SHUTDOWN] Chromium process ${browserPid} killed.`);
            } catch (killErr) {
                actionLogger.warn('[SHUTDOWN] Gagal kill process Chromium:', {
                    pid: browserPid,
                    error: killErr instanceof Error ? killErr.message : String(killErr),
                });
            }
        }

        actionLogger.info('[MTMS-WORKER] Clean shutdown complete.');
    } catch (err) {
        actionLogger.error(
            '[MTMS-WORKER] Error during shutdown:',
            err instanceof Error ? err : new Error(String(err))
        );
    } finally {
        process.exit(0);
    }
};

process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
