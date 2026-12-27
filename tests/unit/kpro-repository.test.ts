import type { Pool } from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createKproRepository } from '@/lib/repositories/kpro.repository';

describe('KproRepository Unit Tests', () => {
    const mockQuery = vi.fn();
    const fakePool = { query: mockQuery } as unknown as Pool;
    const repo = createKproRepository(fakePool);

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('getLastSyncInfo skips SELECT count(*) when includeTotal is false', async () => {
        const finishedAt = new Date('2026-12-27T12:00:00Z');
        mockQuery.mockResolvedValueOnce({
            rows: [{ finished_at: finishedAt, status: 'COMPLETED' }],
        });

        const info = await repo.getLastSyncInfo({ includeTotal: false });

        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(mockQuery.mock.calls[0][0]).toContain('FROM etl.import_jobs');
        expect(mockQuery.mock.calls[0][0]).not.toContain('count(*)');
        expect(info).toEqual({
            lastUpdatedAt: finishedAt,
            totalRecords: 0,
            lastJobStatus: 'COMPLETED',
        });
    });

    it('getLastSyncInfo queries both total count and last job when includeTotal is omitted or true', async () => {
        const finishedAt = new Date('2026-12-27T12:00:00Z');
        mockQuery.mockImplementation(async (sql: string) => {
            if (sql.includes('FROM public.data_kpro')) {
                return { rows: [{ total: '49802' }] };
            }
            if (sql.includes('FROM etl.import_jobs')) {
                return { rows: [{ finished_at: finishedAt, status: 'COMPLETED' }] };
            }
            throw new Error(`Unexpected query: ${sql}`);
        });

        const info = await repo.getLastSyncInfo();

        expect(mockQuery).toHaveBeenCalledTimes(2);
        expect(info).toEqual({
            lastUpdatedAt: finishedAt,
            totalRecords: 49802,
            lastJobStatus: 'COMPLETED',
        });
    });

    it('getLastSyncInfo returns null lastUpdatedAt when finished_at is null', async () => {
        mockQuery.mockResolvedValueOnce({
            rows: [{ finished_at: null, status: 'PROCESSING' }],
        });

        const info = await repo.getLastSyncInfo({ includeTotal: false });

        expect(info).toEqual({
            lastUpdatedAt: null,
            totalRecords: 0,
            lastJobStatus: 'PROCESSING',
        });
    });
});
