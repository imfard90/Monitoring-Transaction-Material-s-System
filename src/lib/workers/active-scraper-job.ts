import { actionLogger } from '@/lib/logger';
import { redis } from '@/lib/redis';
import { type CronRunningStatus, getCronRunningStatus } from '@/lib/services/cron-guard';

export interface ActiveScraperJobInfo {
    kind: 'manual' | 'cron';
    jobId: string | null;
    message: string;
}

export type ActiveScraperJobLookupResult =
    | { status: 'active'; job: ActiveScraperJobInfo }
    | { status: 'idle' }
    | { status: 'unauthorized' };

/**
 * Inspects Redis lock & job state to check whether a manual or scheduled scraper job
 * is currently active, enabling page reloads / re-navigation to resume polling seamlessly.
 */
export async function getActiveScraperJobState(params: {
    lockKey: string;
    jobPrefix: string;
    cronTypes: CronRunningStatus['type'][];
}): Promise<ActiveScraperJobInfo | null> {
    const [lockVal, cronStatus] = await Promise.all([
        redis.get(params.lockKey).catch((err) => {
            actionLogger.warn(`[ACTIVE-JOB] Gagal membaca lock ${params.lockKey}:`, {
                error: err instanceof Error ? err.message : String(err),
            });
            return null;
        }),
        getCronRunningStatus(),
    ]);

    if (lockVal?.startsWith(params.jobPrefix)) {
        try {
            const rawJob = await redis.get(`job:${lockVal}`);
            if (rawJob) {
                const parsed: unknown = JSON.parse(rawJob);
                if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
                    const record = parsed as { status?: unknown; message?: unknown };
                    if (record.status === 'queued' || record.status === 'running') {
                        return {
                            kind: 'manual',
                            jobId: lockVal,
                            message:
                                typeof record.message === 'string' && record.message.trim()
                                    ? record.message
                                    : 'Proses scraping sedang berjalan di latar belakang...',
                        };
                    }
                    // Job already reached terminal state; lock release is imminent
                    return null;
                }
                return null;
            }
        } catch (err) {
            actionLogger.warn(`[ACTIVE-JOB] Gagal membaca status job:${lockVal}:`, {
                error: err instanceof Error ? err.message : String(err),
            });
            return null;
        }

        // Key job:${lockVal} hilang sementara lock masih ada -> anggap masih antre/jalan
        return {
            kind: 'manual',
            jobId: lockVal,
            message: 'Proses scraping sedang berjalan di latar belakang...',
        };
    }

    if (cronStatus && params.cronTypes.includes(cronStatus.type)) {
        return {
            kind: 'cron',
            jobId: null,
            message: `Sinkronisasi terjadwal (${cronStatus.label}) sedang berjalan...`,
        };
    }

    if (lockVal) {
        return {
            kind: 'cron',
            jobId: null,
            message: 'Sinkronisasi sedang berjalan di server...',
        };
    }

    return null;
}
