import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMatrixColumnTypes, sortNteItemTypes } from '@/lib/nte-stock-presentation';
import {
    deriveNteSoName,
    formatNteTransactionType,
    getNteConditionMeta,
    getNteOwnerMeta,
    getNteStatusMeta,
    resolveNteWarehouseAccess,
    sanitizeNteLabel,
} from '@/lib/nte-stock-scope';

const mockGetSessionUser = vi.fn();
const mockGetStockSummary = vi.fn();
const mockGetOverview = vi.fn();
const mockListModels = vi.fn();
const mockListSerials = vi.fn();
const mockGetSerialDetail = vi.fn();

vi.mock('@/lib/auth-server', () => ({
    getSessionUser: () => mockGetSessionUser(),
}));

vi.mock('@/lib/db/db', () => ({ db: {} }));

vi.mock('@/lib/logger', () => ({
    actionLogger: { error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/repositories/nte.repository', () => ({
    createNteRepository: () => ({
        getStockSummary: (...args: unknown[]) => mockGetStockSummary(...args),
    }),
}));

vi.mock('@/lib/repositories/nte-stock.repository', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/repositories/nte-stock.repository')>();
    return {
        ...actual,
        createNteStockRepository: () => ({
            getOverview: (...args: unknown[]) => mockGetOverview(...args),
            listModels: (...args: unknown[]) => mockListModels(...args),
            listSerials: (...args: unknown[]) => mockListSerials(...args),
            getSerialDetail: (...args: unknown[]) => mockGetSerialDetail(...args),
        }),
    };
});

const {
    getNteStock,
    getNteStockOverviewAction,
    getNteStockModelsAction,
    getNteStockSerialsAction,
    getNteSerialDetailAction,
} = await import('@/app/(DashboardLayout)/_actions/nte-stock-actions');

describe('NTE scope & domain helpers', () => {
    it('resolves SuperUser to full access including unmapped district', () => {
        const access = resolveNteWarehouseAccess({
            nik: '906627',
            role: 'SuperUser',
            isSuperUser: true,
            warehouseIds: [],
            isStaff: false,
            permissions: ['*'],
        });
        expect(access).toEqual({
            kind: 'all',
            warehouseIds: null,
            includeUnmappedDistrict: true,
            isStaff: false,
        });
    });

    it('restricts STAFF_GUDANG strictly to assigned warehouseIds', () => {
        const access = resolveNteWarehouseAccess({
            nik: '123456',
            role: 'Staff',
            roleKey: 'STAFF_GUDANG',
            isStaff: true,
            warehouseIds: [1],
            permissions: ['stock:view'],
            scopeBoundary: {
                area: 'Area 3',
                regional: 'Jatim',
                branch: 'Lamongan',
                serviceArea: null,
            },
        });
        expect(access).toEqual({
            kind: 'scoped',
            warehouseIds: [1],
            includeUnmappedDistrict: false,
            isStaff: true,
        });
    });

    it('allows Lamongan PEJABAT_BRANCH access to mapped warehouses and district warehouse', () => {
        const access = resolveNteWarehouseAccess({
            nik: '200001',
            role: 'Manager',
            roleKey: 'PEJABAT_BRANCH',
            isStaff: false,
            warehouseIds: [1, 2, 3, 4, 5],
            permissions: ['stock:view'],
            scopeBoundary: {
                area: 'Area 3',
                regional: 'Jatim',
                branch: 'Lamongan',
                serviceArea: null,
            },
        });
        expect(access).toEqual({
            kind: 'scoped',
            warehouseIds: [1, 2, 3, 4, 5],
            includeUnmappedDistrict: true,
            isStaff: false,
        });
    });

    it('fails closed (kind=none) for TEKNISI or user without stock:view permission', () => {
        const techAccess = resolveNteWarehouseAccess({
            nik: '300001',
            role: 'Teknisi',
            roleKey: 'TEKNISI',
            isStaff: false,
            warehouseIds: [],
            permissions: ['stock:view'],
        });
        expect(techAccess.kind).toBe('none');

        const noPermAccess = resolveNteWarehouseAccess({
            nik: '300002',
            role: 'Staff',
            roleKey: 'STAFF_GUDANG',
            isStaff: true,
            warehouseIds: [1],
            permissions: ['dashboard:view'],
        });
        expect(noPermAccess.kind).toBe('none');
    });

    it('normalizes Bambe labels and removes Karangpilang references', () => {
        expect(sanitizeNteLabel('SO CCAN Bambe')).toBe('SO CCAN Bambe');
        expect(sanitizeNteLabel('TIF SO Karangpilang')).toBe('TIF SO Bambe');
        expect(deriveNteSoName('SO CCAN Bambe')).toBe('Bambe');
        expect(deriveNteSoName('TIF SO Bambe')).toBe('Bambe');
        expect(deriveNteSoName('TIF District Lamongan')).toBe('District Lamongan');
    });

    it('maps SCMT status, condition, owner, and transaction labels properly', () => {
        expect(getNteStatusMeta('AVAILABLE')).toMatchObject({
            label: 'Available',
            isAvailable: true,
            variant: 'lightSuccess',
        });
        expect(getNteStatusMeta('AVAILABLE ASSET')).toMatchObject({
            label: 'Available Asset',
            isAvailable: true,
            variant: 'lightPrimary',
        });
        expect(getNteStatusMeta('ONDELIVERY')).toMatchObject({
            group: 'in_transit',
            isAvailable: false,
        });
        expect(getNteStatusMeta('UNAVAILABLE').variant).toBe('lightError');
        expect(getNteConditionMeta('NORMAL').variant).toBe('lightSuccess');
        expect(getNteOwnerMeta('telkom akses').label).toBe('TELKOM AKSES');
        expect(formatNteTransactionType('DISTRIBUTION TO TECHNICIAN')).toBe(
            'Distribusi ke Teknisi'
        );
    });
});

describe('Stock NTE server actions authentication & validation', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('rejects unauthenticated requests before touching repository', async () => {
        mockGetSessionUser.mockRejectedValue(new Error('Unauthorized'));

        await expect(getNteStock(1)).rejects.toThrow('Unauthorized');
        await expect(getNteStockOverviewAction({ tab: 'tif', scope: 'warehouse' })).rejects.toThrow(
            'Unauthorized'
        );
        await expect(
            getNteStockModelsAction({ tab: 'tif', scope: 'warehouse', page: 1, pageSize: 20 })
        ).rejects.toThrow('Unauthorized');
        await expect(
            getNteStockSerialsAction({ tab: 'tif', scope: 'warehouse', page: 1, pageSize: 20 })
        ).rejects.toThrow('Unauthorized');
        await expect(getNteSerialDetailAction('ZTEGD9DA8DF9')).rejects.toThrow('Unauthorized');

        expect(mockGetOverview).not.toHaveBeenCalled();
        expect(mockListModels).not.toHaveBeenCalled();
        expect(mockListSerials).not.toHaveBeenCalled();
        expect(mockGetSerialDetail).not.toHaveBeenCalled();
    });

    it('returns empty fail-closed overview for TEKNISI without warehouse scope', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '300001',
            role: 'Teknisi',
            roleKey: 'TEKNISI',
            isStaff: false,
            isSuperUser: false,
            warehouseIds: [],
            permissions: ['stock:view'],
        });

        const res = await getNteStockOverviewAction({ tab: 'telkom', scope: 'warehouse' });
        expect(res.success).toBe(true);
        if (res.success) {
            expect(res.hasAccess).toBe(false);
            expect(res.data.tabStats.telkom.totalInWarehouse).toBe(0);
        }
        expect(mockGetOverview).not.toHaveBeenCalled();
    });

    it('forwards scoped warehouse access for STAFF_GUDANG', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '100001',
            role: 'Staff',
            roleKey: 'STAFF_GUDANG',
            isStaff: true,
            isSuperUser: false,
            warehouseIds: [1],
            permissions: ['stock:view'],
        });
        mockListModels.mockResolvedValue({
            rows: [],
            total: 0,
            page: 1,
            pageSize: 20,
            totalPages: 1,
        });

        const res = await getNteStockModelsAction({
            tab: 'tif',
            scope: 'warehouse',
            page: 1,
            pageSize: 20,
        });
        expect(res.success).toBe(true);
        expect(mockListModels).toHaveBeenCalledWith(
            expect.objectContaining({ tab: 'tif', scope: 'warehouse' }),
            expect.objectContaining({
                kind: 'scoped',
                warehouseIds: [1],
                includeUnmappedDistrict: false,
                isStaff: true,
            })
        );
    });

    it('validates invalid parameters via Zod schemas', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '906627',
            role: 'SuperUser',
            isSuperUser: true,
            warehouseIds: [],
            isStaff: false,
            permissions: ['*'],
        });

        const badOverview = await getNteStockOverviewAction({
            tab: 'tsel' as 'tif',
            scope: 'warehouse',
        });
        expect(badOverview.success).toBe(false);

        const badModels = await getNteStockModelsAction({
            tab: 'tif',
            scope: 'warehouse',
            page: 0,
            pageSize: 20,
        });
        expect(badModels.success).toBe(false);

        const badSn = await getNteSerialDetailAction('   ');
        expect(badSn.success).toBe(false);
    });
});

describe('Stock NTE UI & Navigation Contracts', () => {
    it('wires Stock NTE under Home sidebar without exposing transaction or mapping menus', () => {
        const sidebarSrc = readFileSync(
            join(process.cwd(), 'src/app/(DashboardLayout)/layout/sidebar/sidebaritems.ts'),
            'utf8'
        );
        expect(sidebarSrc).toContain("url: '/stock-nte'");
        expect(sidebarSrc).toContain("name: 'Stock NTE'");
        expect(sidebarSrc).not.toContain('/management/nte-mapping');
        expect(sidebarSrc).not.toContain('/apps/nte-transaction');
        expect(sidebarSrc).not.toContain('/form/set-install-nte');
        expect(sidebarSrc).not.toContain('/form/return-nte');
    });

    it('wires separate TIF and TELKOM KPI cards in TopCardsCarousel', () => {
        const carouselSrc = readFileSync(
            join(process.cwd(), 'src/app/components/dashboard/TopCardsCarousel.tsx'),
            'utf8'
        );
        expect(carouselSrc).toContain('Stock NTE TIF');
        expect(carouselSrc).toContain('/stock-nte?tab=tif');
        expect(carouselSrc).toContain('Stock NTE TELKOM');
        expect(carouselSrc).toContain('/stock-nte?tab=telkom');
    });

    it('enforces accessible SheetDescription and keeps Karangpilang out of Stock NTE components', () => {
        const sheetSrc = readFileSync(
            join(
                process.cwd(),
                'src/app/(DashboardLayout)/stock-nte/_components/NteSnDetailSheet.tsx'
            ),
            'utf8'
        );
        expect(sheetSrc).toContain('SheetDescription');
        expect(sheetSrc).toContain('aria-label="Salin serial number"');

        const clientSrc = readFileSync(
            join(
                process.cwd(),
                'src/app/(DashboardLayout)/stock-nte/_components/StockNteDashboardClient.tsx'
            ),
            'utf8'
        );
        expect(clientSrc).not.toMatch(/karangpilang/i);
        expect(clientSrc).toContain('TIF');
        expect(clientSrc).toContain('TELKOM');
    });

    it('keeps Stock NTE client components free of server-only and pino-pulling policy imports', () => {
        const clientFiles = [
            'NteKpiStrip.tsx',
            'NteSnDetailSheet.tsx',
            'NteStatusBadge.tsx',
            'NteWarehouseMatrix.tsx',
            'StockNteDashboardClient.tsx',
        ];
        for (const file of clientFiles) {
            const src = readFileSync(
                join(process.cwd(), 'src/app/(DashboardLayout)/stock-nte/_components', file),
                'utf8'
            );
            expect(src).not.toContain('@/lib/nte-stock-scope');
            expect(src).not.toContain('@/lib/policies');
            expect(src).not.toContain('@/lib/errors');
            expect(src).not.toContain('@/lib/logger');
            expect(src).not.toContain('@/lib/db');
        }
    });

    it('orders ONT tiers and matrix categories canonically while keeping 7 core types', () => {
        expect(
            sortNteItemTypes([
                'L2SW',
                'ADD ON',
                'ONT BIG',
                'SFP',
                'ONT SINGLE',
                'STB',
                'ONT DUAL',
                'ACCESS POINT (AP)',
                'ONT PREMIUM',
            ])
        ).toEqual([
            'ONT SINGLE',
            'ONT DUAL',
            'ONT PREMIUM',
            'ONT BIG',
            'ACCESS POINT (AP)',
            'STB',
            'ADD ON',
            'SFP',
            'L2SW',
        ]);

        // TELKOM tab (no SFP/L2SW) keeps 7 core types only
        expect(buildMatrixColumnTypes(['ADD ON', 'STB', 'ONT DUAL'])).toEqual([
            'ONT SINGLE',
            'ONT DUAL',
            'ONT PREMIUM',
            'ONT BIG',
            'ACCESS POINT (AP)',
            'STB',
            'ADD ON',
        ]);

        // TIF tab (with SFP & L2SW) includes SFP & L2SW at the end
        expect(buildMatrixColumnTypes(['ONT PREMIUM', 'SFP', 'L2SW'])).toEqual([
            'ONT SINGLE',
            'ONT DUAL',
            'ONT PREMIUM',
            'ONT BIG',
            'ACCESS POINT (AP)',
            'STB',
            'ADD ON',
            'SFP',
            'L2SW',
        ]);
    });

    it('renders two stacked AVAILABLE and AVAILABLE ASSET matrix subtables', () => {
        const matrixSrc = readFileSync(
            join(
                process.cwd(),
                'src/app/(DashboardLayout)/stock-nte/_components/NteWarehouseMatrix.tsx'
            ),
            'utf8'
        );
        expect(matrixSrc).toContain('targetStatusCode="AVAILABLE"');
        expect(matrixSrc).toContain('targetStatusCode="AVAILABLE ASSET"');
    });
});
