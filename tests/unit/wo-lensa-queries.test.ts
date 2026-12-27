import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetSessionUser = vi.fn();
const mockSqlExecute = vi.fn();
const mockCountExecuteTakeFirst = vi.fn();
const mockHeadersExecute = vi.fn();
const mockWarehouseOptionsExecute = vi.fn();
const mockWarehouseOptionsWhere = vi.fn();
const mockDetailsExecute = vi.fn();
const mockWhExecute = vi.fn();

vi.mock('@/lib/auth-server', () => ({
    getSessionUser: () => mockGetSessionUser(),
}));

vi.mock('@/lib/warehouse-alias.server', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/warehouse-alias.server')>();
    return {
        ...actual,
        getWarehouseAliasDirectory: vi.fn().mockResolvedValue({
            aliasNames: [
                'SO Karangpilang',
                'SO Karang Pilang',
                'SO Gresik',
                'SO Lamongan',
                'SO Bojonegoro',
                'SO Tuban',
            ],
            groups: [
                ['SO Karangpilang', 'SO Karang Pilang'],
                ['SO Gresik'],
                ['SO Lamongan'],
                ['SO Bojonegoro'],
                ['SO Tuban'],
            ],
            canonicalByAliasKey: {
                sokarangpilang: 'SO Karangpilang',
                sogresik: 'SO Gresik',
                solamongan: 'SO Lamongan',
                sobojonegoro: 'SO Bojonegoro',
                sotuban: 'SO Tuban',
            },
        }),
    };
});

vi.mock('kysely', () => {
    const fakeSql = Object.assign(
        (strings: TemplateStringsArray, ...values: unknown[]) => ({
            strings,
            values,
            execute: mockSqlExecute,
            as: vi.fn().mockReturnThis(),
        }),
        {
            ref: (ref: string) => ref,
        }
    );
    return {
        sql: fakeSql,
    };
});

vi.mock('@/lib/db/db', () => ({
    db: {
        updateTable: vi.fn(() => ({
            set: vi.fn().mockReturnThis(),
            where: vi.fn().mockReturnThis(),
            execute: vi.fn().mockResolvedValue({}),
        })),
        selectFrom: vi.fn((table: string) => {
            if (table === 'inventory.mas_wh') {
                return {
                    select: vi.fn().mockReturnThis(),
                    where: vi.fn().mockReturnThis(),
                    orderBy: vi.fn().mockReturnThis(),
                    execute: mockWhExecute,
                };
            }
            if (table === 'inventory.wo_lensa_list') {
                return {
                    selectAll: vi.fn().mockReturnThis(),
                    innerJoin: vi.fn().mockReturnThis(),
                    where: vi.fn().mockReturnThis(),
                    execute: mockDetailsExecute,
                };
            }
            if (table === 'inventory.rekon_used_header') {
                return {
                    select: vi.fn().mockReturnThis(),
                    where: vi.fn().mockReturnThis(),
                    execute: vi.fn().mockResolvedValue([]),
                };
            }
            if (table === 'inventory.scraper_cronjob_log') {
                return {
                    selectAll: vi.fn().mockReturnThis(),
                    where: vi.fn().mockReturnThis(),
                    orderBy: vi.fn().mockReturnThis(),
                    limit: vi.fn().mockReturnValue({
                        executeTakeFirst: vi.fn().mockResolvedValue(null),
                    }),
                };
            }
            // inventory.wo_lensa_header
            const headerQuery = {
                where: vi.fn().mockReturnThis(),
                orderBy: vi.fn().mockReturnThis(),
                limit: vi.fn().mockReturnThis(),
                offset: vi.fn().mockReturnThis(),
                groupBy: vi.fn().mockReturnThis(),
                having: vi.fn().mockReturnThis(),
                leftJoin: vi.fn().mockReturnThis(),
                select: vi.fn().mockReturnThis(),
                execute: mockHeadersExecute,
                executeTakeFirst: mockCountExecuteTakeFirst,
            };
            const warehouseOptionsQuery = {
                where: mockWarehouseOptionsWhere.mockReturnThis(),
                distinct: vi.fn().mockReturnThis(),
                orderBy: vi.fn().mockReturnThis(),
                execute: mockWarehouseOptionsExecute,
            };
            return {
                select: vi.fn((field: unknown) =>
                    field === 'nama_gudang' ? warehouseOptionsQuery : headerQuery
                ),
                selectAll: vi.fn().mockReturnValue(headerQuery),
                where: vi.fn().mockReturnThis(),
                leftJoin: vi.fn().mockReturnValue(headerQuery),
            };
        }),
    },
}));

import { isOctober2026Cutoff } from '@/lib/services/lensa-wo/types';

const { getWOLensaList, getWOLensaFilterOptions, getWOLensaRefDetails, getWOPemakaianIdOptions } =
    await import('@/app/(DashboardLayout)/reference/wo-lensa-ref/_actions/wo-lensa-queries');

describe('wo-lensa-queries Unit Tests', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetSessionUser.mockResolvedValue({
            id: '1',
            nik: 'ADMIN01',
            role: 'Admin',
            isStaff: false,
            warehouseIds: [],
        });
        mockSqlExecute.mockResolvedValue({ rows: [] });
        mockCountExecuteTakeFirst.mockResolvedValue({ total: 1 });
        mockWarehouseOptionsExecute.mockResolvedValue([
            { nama_gudang: 'SO Gresik' },
            { nama_gudang: 'SO Lamongan' },
            { nama_gudang: 'SO Gresik' },
        ]);
        mockHeadersExecute.mockResolvedValue([
            {
                id: '100',
                pemakaian_id: '10001',
                tanggal_update: '12/10/2026',
                formatted_date: '2026-10-12',
                type: 'provisioning',
                wo_number: 'WO-123',
                nik_pemakai: '12345',
                nama_gudang: 'SO Gresik',
                gi_number: '49123',
                wbs: 'WBS-1',
                rekon_check: false,
            },
        ]);
        mockDetailsExecute.mockResolvedValue([
            {
                id: '1',
                header_id: '100',
                material_id: 'CLAMP-HOOK',
                material_desc: 'Clamp Hook',
                uom: 'Pcs',
                qty_pemakaian: 2,
            },
        ]);
        mockWhExecute.mockResolvedValue([{ name: 'SO Gresik' }]);
    });

    it('returns paginated WO Lensa results with joined materials for Admin', async () => {
        const result = await getWOLensaList({ page: 1, pageSize: 20 });

        expect(result.success).toBe(true);
        expect(result.data?.total).toBe(1);
        expect(result.data?.headers).toHaveLength(1);
        expect(result.data?.headers[0].id).toBe('100');
        expect(result.data?.headers[0].materials).toHaveLength(1);
        expect(result.data?.headers[0].materials?.[0].material_id).toBe('CLAMP-HOOK');
        expect(result.data?.warehouses).toEqual(['SO Gresik', 'SO Lamongan']);
    });

    it('returns empty array if Staff user has no assigned warehouses', async () => {
        mockGetSessionUser.mockResolvedValue({
            id: '2',
            nik: 'STAFF01',
            role: 'Staff',
            isStaff: true,
            warehouseIds: [],
        });

        const result = await getWOLensaList({ page: 1, pageSize: 20 });

        expect(result.success).toBe(true);
        expect(result.data?.total).toBe(0);
        expect(result.data?.headers).toEqual([]);
    });

    it('limits warehouse options to the Staff warehouse scope', async () => {
        mockGetSessionUser.mockResolvedValue({
            id: '2',
            nik: 'STAFF01',
            role: 'Staff',
            isStaff: true,
            warehouseIds: [7],
        });
        mockWhExecute.mockResolvedValue([{ name: 'SO Gresik' }]);
        mockWarehouseOptionsExecute.mockResolvedValue([
            { nama_gudang: 'SO Gresik' },
            { nama_gudang: 'SO Surabaya' },
        ]);

        const result = await getWOLensaList({ page: 1, pageSize: 20 });

        expect(result.success).toBe(true);
        expect(mockWarehouseOptionsWhere).toHaveBeenCalledWith(
            expect.objectContaining({
                values: expect.arrayContaining([expect.arrayContaining(['SO Gresik'])]),
            })
        );
    });

    it('retrieves filter options correctly', async () => {
        const options = await getWOLensaFilterOptions();
        expect(options.warehouses).toEqual(['SO Gresik', 'SO Lamongan']);
    });

    it('retrieves header details by header ID', async () => {
        const details = await getWOLensaRefDetails('100');
        expect(details.success).toBe(true);
        expect(details.data).toHaveLength(1);
    });

    it('retrieves pemakaian ID options for dropdown correctly', async () => {
        mockHeadersExecute.mockResolvedValueOnce([
            {
                id: '10',
                pemakaian_id: '998877',
                wo_number: 'WO-998877',
                nama_gudang: 'SO Gresik',
                item_count: 0,
            },
            {
                id: '11',
                pemakaian_id: '998878',
                wo_number: null,
                nama_gudang: null,
                item_count: 0,
            },
        ]);

        const res = await getWOPemakaianIdOptions();
        expect(res.error).toBeUndefined();
        expect(res.success).toBe(true);
        expect(res.data).toHaveLength(2);
        expect(res.data?.[0].value).toBe('998877');
        expect(res.data?.[0].has_details).toBe(false);
        expect(res.data?.[0].label).toBe('998877 — WO: WO-998877 (SO Gresik)');
        expect(res.data?.[1].value).toBe('998878');
        expect(res.data?.[1].has_details).toBe(false);
        expect(res.data?.[1].label).toBe('998878 — Tanpa No WO');
    });

    it('returns empty pemakaian ID options when staff has no assigned warehouse', async () => {
        mockGetSessionUser.mockResolvedValue({
            id: '2',
            nik: 'STAFF01',
            role: 'Staff',
            isStaff: true,
            warehouseIds: [],
        });

        const res = await getWOPemakaianIdOptions();
        expect(res.error).toBeUndefined();
        expect(res.success).toBe(true);
        expect(res.data).toEqual([]);
    });

    describe('isOctober2026Cutoff', () => {
        it('identifies October 2026 dates correctly', () => {
            expect(isOctober2026Cutoff('2026-10-01')).toBe(true);
            expect(isOctober2026Cutoff('2026-10-15')).toBe(true);
            expect(isOctober2026Cutoff('2026-10-31')).toBe(true);
            expect(isOctober2026Cutoff(new Date('2026-10-15T00:00:00Z'))).toBe(true);
            expect(isOctober2026Cutoff(new Date('2026-09-30T17:00:00Z'))).toBe(true); // 2026-10-01 WIB
        });

        it('rejects dates outside October 2026', () => {
            expect(isOctober2026Cutoff('2026-11-01')).toBe(false);
            expect(isOctober2026Cutoff('2026-09-30')).toBe(false);
            expect(isOctober2026Cutoff('2025-10-15')).toBe(false);
            expect(isOctober2026Cutoff(null)).toBe(false);
            expect(isOctober2026Cutoff(undefined)).toBe(false);
            expect(isOctober2026Cutoff('')).toBe(false);
        });
    });
});
