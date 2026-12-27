import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetSessionUser = vi.fn();
const mockExecuteTakeFirst = vi.fn();
const mockExecute = vi.fn();

vi.mock('@/lib/auth-server', () => ({
    getSessionUser: () => mockGetSessionUser(),
}));

vi.mock('@/lib/logger', () => ({
    actionLogger: { error: vi.fn() },
}));

vi.mock('@/lib/db/db', () => {
    const chain: Record<string, unknown> = {};
    const builder = () => chain;
    chain.leftJoin = builder;
    chain.innerJoin = builder;
    chain.select = builder;
    chain.selectAll = builder;
    chain.distinct = builder;
    chain.orderBy = builder;
    chain.where = builder;
    chain.executeTakeFirst = mockExecuteTakeFirst;
    chain.execute = mockExecute;
    return {
        db: {
            selectFrom: () => chain,
        },
    };
});

const {
    getInOutTagFilterOptions,
    getInOutTagItems,
    getInoutTagItemsByHeaderId,
    getMaterialsWithStock,
    getReturnMaterialItemsByHeaderId,
} = await import('@/app/(DashboardLayout)/apps/inout-tag/_actions/tag-item-queries');

describe('tag-item-queries authorization (RBAC + SBAC)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('denies TEKNISI reading inout tag items by headerId', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '16881081',
            role: 'Teknisi',
            roleKey: 'TEKNISI',
            warehouseIds: [],
            isStaff: false,
            permissions: ['dashboard:view', 'stock:view', 'return:create'],
        });

        const res = await getInOutTagItems(101);
        expect(res.success).toBe(false);
        expect(res.data).toEqual([]);
        expect(mockExecute).not.toHaveBeenCalled();
    });

    it('denies Staff reading inout tag items for unrelated warehouses', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '21980128',
            role: 'Staff',
            roleKey: 'STAFF_GUDANG',
            warehouseIds: [1],
            isStaff: true,
            permissions: ['inout_tag:transfer'],
        });
        mockExecuteTakeFirst.mockResolvedValue({
            from_wh_id: 2,
            to_wh_id: 3,
            from_pic_1: '999999',
            from_pic_2: null,
            to_pic_1: '888888',
            to_pic_2: null,
        });

        const res = await getInoutTagItemsByHeaderId(202);
        expect(res.success).toBe(false);
        expect(mockExecute).not.toHaveBeenCalled();
    });

    it('allows Staff reading inout tag items when header touches their warehouse', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '21980128',
            role: 'Staff',
            roleKey: 'STAFF_GUDANG',
            warehouseIds: [1],
            isStaff: true,
            permissions: ['inout_tag:transfer'],
        });
        mockExecuteTakeFirst.mockResolvedValue({
            from_wh_id: 7,
            to_wh_id: 1,
            from_pic_1: null,
            from_pic_2: null,
            to_pic_1: '21980128',
            to_pic_2: null,
        });
        mockExecute.mockResolvedValue([
            {
                id: '1',
                header_id: '202',
                action: 'accept',
                action_id: 'ACC-1',
                designator_id: 10,
                qty: 5,
                material_code: 'MAT-1',
                material_description: 'Desc',
                material_unit: 'PCS',
            },
        ]);

        const res = await getInoutTagItemsByHeaderId(202);
        expect(res.success).toBe(true);
        expect(res.data).toHaveLength(1);
    });

    it('denies return item read when Staff warehouse does not match return header warehouse', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '21980128',
            role: 'Staff',
            roleKey: 'STAFF_GUDANG',
            warehouseIds: [1],
            isStaff: true,
            permissions: ['inout_tag:transfer'],
        });
        mockExecuteTakeFirst.mockResolvedValue({ warehouse_id: 4 });

        const res = await getReturnMaterialItemsByHeaderId(303);
        expect(res.success).toBe(false);
        expect(res.data).toEqual([]);
        expect(mockExecute).not.toHaveBeenCalled();
    });

    it('blocks STAFF_GUDANG without inout_tag:create from probing other warehouse stock', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '21980128',
            role: 'Staff',
            roleKey: 'STAFF_GUDANG',
            warehouseIds: [1],
            isStaff: true,
            permissions: ['inout_tag:transfer'],
        });

        const res = await getMaterialsWithStock(2);
        expect(res.success).toBe(false);
        expect(res.data).toEqual([]);
    });

    it('denies TL_SA without inout_tag permissions from reading tag filter options', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '22000001',
            role: 'TL',
            roleKey: 'TL_SA',
            warehouseIds: [1],
            isStaff: false,
            permissions: ['dashboard:view', 'stock:view', 'return:approve'],
        });

        const res = await getInOutTagFilterOptions();
        expect(res.toWhOptions).toEqual([]);
        expect(mockExecute).not.toHaveBeenCalled();
    });
});
