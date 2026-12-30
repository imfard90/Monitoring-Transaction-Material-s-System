import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
    mockGetSessionUser,
    mockGetCronRunningStatus,
    mockIsWorkerActive,
    mockDispatchWorkerJob,
    mockRedisGet,
    mockRedisSet,
    mockRedisDel,
    mockRevalidatePath,
} = vi.hoisted(() => ({
    mockGetSessionUser: vi.fn(),
    mockGetCronRunningStatus: vi.fn(),
    mockIsWorkerActive: vi.fn(),
    mockDispatchWorkerJob: vi.fn(),
    mockRedisGet: vi.fn(),
    mockRedisSet: vi.fn(),
    mockRedisDel: vi.fn(),
    mockRevalidatePath: vi.fn(),
}));

vi.mock('next/cache', () => ({
    revalidatePath: mockRevalidatePath,
}));

vi.mock('@/lib/auth-server', () => ({
    getSessionUser: mockGetSessionUser,
}));

vi.mock('@/lib/redis', () => ({
    redis: {
        get: mockRedisGet,
        set: mockRedisSet,
        del: mockRedisDel,
    },
}));

vi.mock('@/lib/services/cron-guard', () => ({
    getCronRunningStatus: mockGetCronRunningStatus,
}));

vi.mock('@/lib/workers/worker-client', () => ({
    isWorkerActive: mockIsWorkerActive,
    dispatchWorkerJob: mockDispatchWorkerJob,
}));

vi.mock('@/lib/services/lensa-wo-service', () => ({
    executeWOLensaScraping: vi.fn(),
    scrapeSingleWODetailService: vi.fn(),
}));

vi.mock('@/lib/services/lensa-out-service', () => ({
    executeOutLensaScraping: vi.fn(),
    scrapeSingleOutLensaDetailService: vi.fn(),
}));

vi.mock('@/lib/lensa-scraper/lensa-scraper', () => ({
    scrapeReservation: vi.fn(),
    withPromiseTimeout: async <T>(promise: Promise<T>) => promise,
}));

vi.mock('@/lib/db/db', () => ({
    db: {},
}));

vi.mock('@/lib/repositories/scraper-log.repository', () => ({
    scraperLogRepository: {},
}));

vi.mock('@/lib/logger', () => ({
    actionLogger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
    },
}));

import { checkScrapingStatus } from '@/app/(DashboardLayout)/reference/out-lensa-ref/_actions/out-lensa-queries';
import {
    checkWOScrapingStatus,
    triggerWOScraping,
} from '@/app/(DashboardLayout)/reference/wo-lensa-ref/_actions/wo-lensa-scraper';
import { AuthenticationError } from '@/lib/errors';
import { pollScraperJob } from '@/lib/utils/poll-scraper-job';
import {
    detectAndRecoverStalledBrowser,
    runWorkerJobWithTimeout,
    WORKER_STALL_TIMEOUT_MS,
} from '@/lib/workers/scraper-job-runner';

describe('Scraper worker timeout, watchdog recovery, WO lock & UI polling', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetSessionUser.mockResolvedValue({ nik: '906627', isStaff: false });
        mockGetCronRunningStatus.mockResolvedValue(null);
        mockIsWorkerActive.mockResolvedValue(true);
        mockDispatchWorkerJob.mockResolvedValue(true);
        mockRedisSet.mockResolvedValue('OK');
        mockRedisDel.mockResolvedValue(1);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('enforces job execution deadline, marks Redis job error, force-closes wedged Chromium, and frees lock', async () => {
        vi.useFakeTimers();

        const redisStore = {
            set: vi.fn().mockResolvedValue('OK'),
            del: vi.fn().mockResolvedValue(1),
        };
        const closeBrowser = vi.fn().mockResolvedValue(undefined);

        const jobPromise = runWorkerJobWithTimeout({
            job: {
                id: 'wo_lensa_scrape_1',
                type: 'scrape:wo-lensa',
                fullLoop: true,
                createdAt: Date.now(),
            },
            run: () => new Promise<void>(() => {}),
            redisStore,
            closeBrowser,
            timeoutMs: 5_000,
        });

        await vi.advanceTimersByTimeAsync(5_100);
        const result = await jobPromise;

        expect(result.timedOut).toBe(true);
        expect(closeBrowser).toHaveBeenCalledWith(true);
        expect(redisStore.set).toHaveBeenCalledWith(
            'job:wo_lensa_scrape_1',
            expect.stringContaining('"status":"error"'),
            'EX',
            3600
        );
        expect(redisStore.del).toHaveBeenCalledWith('lock:wo_lensa_scrape');
    });

    it('recovers stalled browser in watchdog when activeOperations > 0 has no activity beyond threshold', async () => {
        const closeBrowser = vi.fn().mockResolvedValue(undefined);
        const now = 1_800_000_000_000;

        const healthy = await detectAndRecoverStalledBrowser({
            isJobActive: true,
            activeJobStartedAt: now - 60_000,
            activeCronLabel: null,
            health: {
                connected: true,
                pid: 852139,
                contexts: 1,
                activeOperations: 1,
                oldestActiveLeaseAt: now - 60_000,
                lastLeaseActivityAt: now - 30_000,
            },
            closeBrowser,
            now,
        });
        expect(healthy).toBe('healthy_active');
        expect(closeBrowser).not.toHaveBeenCalled();

        const recovered = await detectAndRecoverStalledBrowser({
            isJobActive: true,
            activeJobStartedAt: now - (WORKER_STALL_TIMEOUT_MS + 60_000),
            activeCronLabel: null,
            health: {
                connected: true,
                pid: 852139,
                contexts: 1,
                activeOperations: 1,
                oldestActiveLeaseAt: now - (WORKER_STALL_TIMEOUT_MS + 60_000),
                lastLeaseActivityAt: now - (WORKER_STALL_TIMEOUT_MS + 5_000),
            },
            closeBrowser,
            now,
        });
        expect(recovered).toBe('recovered_stalled');
        expect(closeBrowser).toHaveBeenCalledWith(true);
    });

    it('acquires lock:wo_lensa_scrape on triggerWOScraping and rejects concurrent triggers', async () => {
        mockRedisSet.mockResolvedValueOnce(null);
        const blocked = await triggerWOScraping();
        expect(blocked.success).toBe(false);
        expect(blocked).toHaveProperty('error', expect.stringContaining('sedang berjalan'));
        expect(mockDispatchWorkerJob).not.toHaveBeenCalled();

        mockRedisSet.mockResolvedValueOnce('OK').mockResolvedValueOnce('OK');
        mockDispatchWorkerJob.mockResolvedValueOnce(false);
        const failedDispatch = await triggerWOScraping();
        expect(failedDispatch.success).toBe(false);
        expect(mockRedisDel).toHaveBeenCalledWith('lock:wo_lensa_scrape');
    });

    it('returns unauthorized cleanly from checkScrapingStatus and checkWOScrapingStatus when session expired or staff', async () => {
        mockGetSessionUser.mockRejectedValueOnce(new AuthenticationError('Expired'));
        expect(await checkScrapingStatus('job-1')).toEqual({ status: 'unauthorized' });

        mockGetSessionUser.mockResolvedValueOnce({ nik: '123456', isStaff: true });
        expect(await checkWOScrapingStatus('job-2')).toEqual({ status: 'unauthorized' });
    });

    it('stops client polling immediately on not_found or unauthorized', async () => {
        vi.useFakeTimers();

        const notFoundPromise = pollScraperJob({
            trigger: async () => ({ success: true, jobId: 'job-missing' }),
            checkStatus: async () => ({ status: 'not_found' }),
            intervalMs: 100,
        });
        const rejectionNotFound = expect(notFoundPromise).rejects.toThrow('tidak ditemukan');
        await vi.advanceTimersByTimeAsync(150);
        await rejectionNotFound;

        const unauthPromise = pollScraperJob({
            trigger: async () => ({ success: true, jobId: 'job-auth' }),
            checkStatus: async () => ({ status: 'unauthorized' }),
            intervalMs: 100,
        });
        const rejectionUnauth = expect(unauthPromise).rejects.toThrow('Sesi Anda telah berakhir');
        await vi.advanceTimersByTimeAsync(150);
        await rejectionUnauth;
    });
});
