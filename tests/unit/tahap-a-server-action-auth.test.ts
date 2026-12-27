import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthenticationError } from '@/lib/errors';

const mockGetSessionUser = vi.fn();
const mockDbSelectFrom = vi.fn();
const mockRedisGet = vi.fn();

vi.mock('@/lib/auth-server', () => ({
    getSessionUser: () => mockGetSessionUser(),
}));

vi.mock('@/lib/db/db', () => ({
    db: {
        selectFrom: (...args: unknown[]) => mockDbSelectFrom(...args),
    },
}));

vi.mock('@/lib/redis', () => ({
    redis: {
        get: (...args: unknown[]) => mockRedisGet(...args),
        set: vi.fn(),
        del: vi.fn(),
    },
}));

vi.mock('@/lib/logger', () => ({
    actionLogger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    securityLogger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

vi.mock('@/lib/lensa-scraper/lensa-scraper', () => ({
    scrapeReservation: vi.fn(),
}));

vi.mock('@/lib/services/lensa-out-service', () => ({
    executeOutLensaScraping: vi.fn(),
    scrapeSingleOutLensaDetailService: vi.fn(),
}));

vi.mock('@/lib/services/lensa-wo-service', () => ({
    executeWOLensaScraping: vi.fn(),
    scrapeSingleWODetailService: vi.fn(),
}));

vi.mock('@/lib/services/bulk-stock-scraper', () => ({
    bulkScrapeStockTeknisi: vi.fn(),
}));

vi.mock('@/lib/google_ecosystem/sheets-stock-sync', () => ({
    loadOtherStockCache: vi.fn(),
    OTHER_STOCK_SYNC_LOCK_KEY: 'lock:other_stock_sync',
    OTHER_STOCK_SYNC_LOCK_TTL_SECONDS: 600,
    syncOtherStock: vi.fn(),
}));

describe('Tahap A server action fail-closed authorization regressions', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetSessionUser.mockRejectedValue(new AuthenticationError('Unauthorized'));
    });

    it('getOutMaterialItems rejects unauthenticated callers cleanly', async () => {
        const { getOutMaterialItems } = await import(
            '@/app/(DashboardLayout)/apps/out-material/_actions/out-material-actions'
        );
        const res = await getOutMaterialItems(100);
        expect(res).toEqual({ success: false, data: [] });
        expect(mockDbSelectFrom).not.toHaveBeenCalled();
    });

    it('getStockBalances rejects unauthenticated callers cleanly', async () => {
        const { getStockBalances } = await import(
            '@/app/(DashboardLayout)/_actions/dashboard-stock-queries'
        );
        const res = await getStockBalances();
        expect(res.success).toBe(false);
        expect(mockDbSelectFrom).not.toHaveBeenCalled();
    });

    it('checkBulkScrapingStatus rejects unauthenticated and Staff callers cleanly', async () => {
        const { checkBulkScrapingStatus } = await import(
            '@/app/(DashboardLayout)/reference/stock-comparison/_actions/bulk-scraping-actions'
        );
        const unauthRes = await checkBulkScrapingStatus('job-1');
        expect(unauthRes.status).toBe('error');
        expect(mockRedisGet).not.toHaveBeenCalled();

        mockGetSessionUser.mockResolvedValueOnce({
            nik: 'STAFF01',
            isStaff: true,
            isSuperUser: false,
            warehouseIds: [1],
        });
        const staffRes = await checkBulkScrapingStatus('job-1');
        expect(staffRes.status).toBe('error');
        expect(mockRedisGet).not.toHaveBeenCalled();
    });

    it('out-lensa-actions and wo-lensa-actions no longer export internal unauthenticated triggers', async () => {
        const outMod = await import(
            '@/app/(DashboardLayout)/reference/out-lensa-ref/_actions/out-lensa-actions'
        );
        const woMod = await import(
            '@/app/(DashboardLayout)/reference/wo-lensa-ref/_actions/wo-lensa-actions'
        );
        expect('internalTriggerScraping' in outMod).toBe(false);
        expect('internalTriggerWOScraping' in woMod).toBe(false);
    });

    it('scrapeReservationAction rejects unauthenticated requests fail-closed', async () => {
        const { scrapeReservationAction } = await import(
            '@/app/(DashboardLayout)/reference/out-lensa-ref/_actions/out-lensa-commands'
        );
        const res = await scrapeReservationAction('RES-100');
        expect(res).toHaveProperty('error');
        expect(mockDbSelectFrom).not.toHaveBeenCalled();
    });
});
