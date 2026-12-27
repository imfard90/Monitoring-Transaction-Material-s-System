import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockRedisGet = vi.fn();
const mockRedisSet = vi.fn();
const mockDbExecute = vi.fn();
const mockScrapeMissingWOGiHeaders = vi.fn();
const mockInsertWOLensaStagingBatch = vi.fn();
const mockProcessWOLensaStaging = vi.fn();
const mockRefreshMViews = vi.fn();
const mockProcessRejectedWOLensaItems = vi.fn();
const mockGetWarehouseLensaCandidates = vi.fn();
const mockExecuteWithLensaFallback = vi.fn();

vi.mock('@/lib/redis', () => ({
    redis: {
        get: (...args: unknown[]) => mockRedisGet(...args),
        set: (...args: unknown[]) => mockRedisSet(...args),
        del: vi.fn().mockResolvedValue(1),
    },
}));

vi.mock('@/lib/logger', () => ({
    actionLogger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    },
}));

vi.mock('@/lib/repositories/lensa-elt.repository', () => ({
    lensaEltRepository: {
        insertWOLensaStagingBatch: (...args: unknown[]) => mockInsertWOLensaStagingBatch(...args),
        processWOLensaStaging: (...args: unknown[]) => mockProcessWOLensaStaging(...args),
        refreshLensaMaterializedViewsSafe: (...args: unknown[]) => mockRefreshMViews(...args),
    },
}));

vi.mock('@/lib/services/lensa-crypto', () => ({
    asyncPool: async <T, R>(_limit: number, array: T[], iteratorFn: (item: T) => Promise<R>) => {
        const ret: R[] = [];
        for (const item of array) {
            ret.push(await iteratorFn(item));
        }
        return ret;
    },
}));

vi.mock('@/lib/services/lensa-credential-helper', () => ({
    executeWithLensaFallback: (...args: unknown[]) => mockExecuteWithLensaFallback(...args),
    getActiveWarehousesWithLensaCandidates: vi.fn().mockResolvedValue([]),
    getWarehouseLensaCandidates: (...args: unknown[]) => mockGetWarehouseLensaCandidates(...args),
}));

vi.mock('@/lib/services/lensa-wo/rollback-service', () => ({
    processRejectedWOLensaItems: (...args: unknown[]) => mockProcessRejectedWOLensaItems(...args),
}));

vi.mock('@/lib/lensa-scraper/lensa-scraper', () => ({
    isRejectedWONumber: (wo?: string | null) => Boolean(wo?.toUpperCase().includes('REJECTED')),
    scrapeMissingWOGiHeaders: (...args: unknown[]) => mockScrapeMissingWOGiHeaders(...args),
    scrapeWOLensaDetails: vi.fn().mockResolvedValue([]),
    scrapeWOLensaHeaders: vi.fn().mockResolvedValue([]),
}));

const mockWhereCalls: unknown[][] = [];

vi.mock('@/lib/db/db', () => ({
    db: {
        selectFrom: vi.fn((table: string) => ({
            select: vi.fn().mockReturnThis(),
            selectAll: vi.fn().mockReturnThis(),
            leftJoin: vi.fn().mockReturnThis(),
            where: vi.fn((...args: unknown[]) => {
                mockWhereCalls.push([table, ...args]);
                return {
                    select: vi.fn().mockReturnThis(),
                    where: vi.fn().mockReturnThis(),
                    orderBy: vi.fn().mockReturnThis(),
                    limit: vi.fn().mockReturnThis(),
                    execute: (...execArgs: unknown[]) => mockDbExecute(table, ...execArgs),
                };
            }),
            orderBy: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            execute: (...execArgs: unknown[]) => mockDbExecute(table, ...execArgs),
        })),
    },
}));

describe('WO Lensa Missing GI Sync & Completed Skip-Set', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockWhereCalls.length = 0;
        mockRedisGet.mockResolvedValue(null);
        mockRedisSet.mockResolvedValue('OK');
        mockInsertWOLensaStagingBatch.mockResolvedValue(undefined);
        mockProcessWOLensaStaging.mockResolvedValue({ processedCount: 1, errorCount: 0 });
        mockRefreshMViews.mockResolvedValue({ outLensaRefreshed: true, woLensaRefreshed: true });
        mockProcessRejectedWOLensaItems.mockResolvedValue(undefined);
        mockGetWarehouseLensaCandidates.mockResolvedValue([
            { username: 'pic_bjn', password: 'secret', source: 'pic_1' },
        ]);
        mockExecuteWithLensaFallback.mockImplementation(
            async (
                candidates: Array<{ username: string; password: string }>,
                fn: (c: { username: string; password: string }) => Promise<unknown>
            ) => fn(candidates[0])
        );
    });

    it('excludes rows with empty gi_number in getExistingCompletedWOPemakaianIds so they are re-scraped', async () => {
        mockDbExecute.mockResolvedValueOnce([{ pemakaian_id: 100139014 }]);

        const { getExistingCompletedWOPemakaianIds } = await import(
            '@/lib/services/lensa-wo/sync-service'
        );

        const ids = await getExistingCompletedWOPemakaianIds();
        expect(ids).toEqual(['100139014']);
    });

    it('backfills missing gi_number via ELT staging and resets cursor when batch < limit', async () => {
        mockDbExecute.mockImplementation(async (table: string) => {
            if (table === 'inventory.wo_lensa_header') {
                return [
                    {
                        id: 1409,
                        pemakaian_id: '100139013',
                        wo_number: 'DGPS261018091409398745829-AOi4261018091409679f2ec60',
                        nama_gudang: 'SO Bojonegoro',
                        warehouse_id: 4,
                    },
                ];
            }
            if (table === 'inventory.mas_wh') {
                return [{ id: 4, name: 'SO Bojonegoro', pic_1: '21980128', pic_2: null }];
            }
            return [];
        });

        mockScrapeMissingWOGiHeaders.mockResolvedValueOnce({
            updatedHeaders: [
                {
                    pemakaian_id: '100139013',
                    gi_number: '4913431707',
                    nama_gudang: 'SO Bojonegoro',
                    nik_pemakai: '22990177',
                    tanggal_update: '18/10/2026',
                    formatted_date: '2026-10-18',
                    type: 'provisioning',
                    wbs: '26PV12R504-0003-01-01-01',
                    wo_number: 'DGPS261018091409398745829-AOi4261018091409679f2ec60',
                },
            ],
            rejectedHeaders: [],
        });

        const { syncMissingWOGiNumbers } = await import('@/lib/services/lensa-wo/sync-service');

        const updatedCount = await syncMissingWOGiNumbers({ limit: 100, action: 'system' });

        expect(updatedCount).toBe(1);
        expect(mockScrapeMissingWOGiHeaders).toHaveBeenCalledWith(
            [
                {
                    pemakaian_id: '100139013',
                    wo_number: 'DGPS261018091409398745829-AOi4261018091409679f2ec60',
                },
            ],
            'pic_bjn',
            'secret'
        );
        expect(mockInsertWOLensaStagingBatch).toHaveBeenCalledTimes(1);
        expect(mockProcessWOLensaStaging).toHaveBeenCalledTimes(1);
        expect(mockRefreshMViews).toHaveBeenCalledTimes(1);
        expect(mockRedisSet).toHaveBeenCalledWith(
            'wo_lensa:missing_gi_cursor_id',
            '0',
            'EX',
            604800
        );
    });

    it('advances Redis cursor to last id when batch equals limit and triggers rejected rollback', async () => {
        mockRedisGet.mockResolvedValueOnce('1400');

        mockDbExecute.mockImplementation(async (table: string) => {
            if (table === 'inventory.wo_lensa_header') {
                return [
                    {
                        id: 1409,
                        pemakaian_id: '100139013',
                        wo_number: 'DGPS261018091409398745829-AOi4261018091409679f2ec60',
                        nama_gudang: 'SO Bojonegoro',
                        warehouse_id: 4,
                    },
                    {
                        id: 1410,
                        pemakaian_id: '100139099',
                        wo_number: 'SC12345',
                        nama_gudang: 'SO Bojonegoro',
                        warehouse_id: 4,
                    },
                ];
            }
            if (table === 'inventory.mas_wh') {
                return [{ id: 4, name: 'SO Bojonegoro', pic_1: '21980128', pic_2: null }];
            }
            return [];
        });

        mockScrapeMissingWOGiHeaders.mockResolvedValueOnce({
            updatedHeaders: [],
            rejectedHeaders: [
                {
                    pemakaian_id: '100139099',
                    wo_number: 'SC12345-REJECTED-1',
                    nama_gudang: 'SO Bojonegoro',
                    nik_pemakai: '22990177',
                },
            ],
        });

        const { syncMissingWOGiNumbers } = await import('@/lib/services/lensa-wo/sync-service');

        const updatedCount = await syncMissingWOGiNumbers({ limit: 2, action: 'manual' });

        expect(updatedCount).toBe(0);
        expect(mockRedisSet).toHaveBeenCalledWith(
            'wo_lensa:missing_gi_cursor_id',
            '1410',
            'EX',
            604800
        );
        expect(mockProcessRejectedWOLensaItems).toHaveBeenCalledWith(
            [
                {
                    pemakaian_id: '100139099',
                    wo_number: 'SC12345-REJECTED-1',
                    nama_gudang: 'SO Bojonegoro',
                    nik_pemakai: '22990177',
                },
            ],
            'gi-backfill-service'
        );
    });

    it('throws error when ELT SP reports errorCount > 0 instead of failing silently', async () => {
        mockDbExecute.mockImplementation(async (table: string) => {
            if (table === 'inventory.wo_lensa_header') {
                return [
                    {
                        id: 1409,
                        pemakaian_id: '100139013',
                        wo_number: 'SC99999',
                        nama_gudang: 'SO Bojonegoro',
                        warehouse_id: 4,
                    },
                ];
            }
            if (table === 'inventory.mas_wh') {
                return [{ id: 4, name: 'SO Bojonegoro', pic_1: '21980128', pic_2: null }];
            }
            return [];
        });
        mockScrapeMissingWOGiHeaders.mockResolvedValueOnce({
            updatedHeaders: [
                {
                    pemakaian_id: '100139013',
                    gi_number: '4913431707',
                    nama_gudang: 'SO Bojonegoro',
                    nik_pemakai: '22990177',
                    tanggal_update: '18/10/2026',
                    formatted_date: '2026-10-18',
                    type: 'provisioning',
                    wbs: null,
                    wo_number: 'SC99999',
                },
            ],
            rejectedHeaders: [],
        });
        mockProcessWOLensaStaging.mockResolvedValueOnce({ processedCount: 0, errorCount: 1 });

        const { syncMissingWOGiNumbers } = await import('@/lib/services/lensa-wo/sync-service');
        await expect(syncMissingWOGiNumbers({ limit: 100, action: 'system' })).rejects.toThrow(
            /SP ELT WO Lensa gagal/i
        );
    });
});
