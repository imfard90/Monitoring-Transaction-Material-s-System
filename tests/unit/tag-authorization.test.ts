import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetSessionUser = vi.fn();
const mockDbExecuteTakeFirst = vi.fn();
const mockSqlExecute = vi.fn();
const mockCheckAndStoreIdempotency = vi.fn();

vi.mock('@/lib/auth-server', () => ({
    getSessionUser: () => mockGetSessionUser(),
}));

vi.mock('next/cache', () => ({
    revalidatePath: vi.fn(),
}));

vi.mock('@/lib/security/idempotency', () => ({
    checkAndStoreIdempotency: (key: string, data: any, callback: any) =>
        mockCheckAndStoreIdempotency(key, data, callback),
}));

vi.mock('@/lib/db/db', () => ({
    db: {
        selectFrom: () => ({
            leftJoin: () => ({
                leftJoin: () => ({
                    select: () => ({
                        where: () => ({
                            executeTakeFirst: mockDbExecuteTakeFirst,
                        }),
                    }),
                }),
            }),
        }),
    },
}));

const mockSqlCalls: { strings: TemplateStringsArray; values: any[] }[] = [];

vi.mock('kysely', () => {
    const fakeSql = (strings: TemplateStringsArray, ...values: any[]) => {
        mockSqlCalls.push({ strings, values });
        return {
            strings,
            values,
            execute: mockSqlExecute,
        };
    };
    return {
        sql: fakeSql,
    };
});

vi.mock('@/lib/logger', () => ({
    actionLogger: {
        error: vi.fn(),
    },
    securityLogger: {
        warn: vi.fn(),
    },
}));

const mockRateLimit = vi.fn().mockResolvedValue({ success: true });
vi.mock('@/lib/security/rate-limit', () => ({
    rateLimit: (...args: unknown[]) => mockRateLimit(...args),
}));

const { createTag, updateTag, cancelTag } = await import(
    '@/app/(DashboardLayout)/apps/inout-tag/_actions/tag-commands'
);

describe('createTag RBAC + SBAC authorization', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockCheckAndStoreIdempotency.mockImplementation((_key, data, cb) =>
            cb(data).then((res: any) => ({ isDuplicate: false, result: res }))
        );
        mockSqlExecute.mockResolvedValue({
            rows: [{ p_id_trx: 'TRX-TAG-VDRS-GSK-26120158' }],
        });
    });

    const validPayload = {
        fromWhId: 7,
        toWhId: 2,
        requestId: 'REQ-001',
        vendorName: 'Vendor Uji',
        cost: 0,
        items: [{ designator_id: 166, qty: 2 }],
        idemKey: 'idem-create-1',
    };

    it('denies STAFF_GUDANG even when user has inout_tag:transfer and toWhId matches warehouseIds', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '20950080',
            role: 'Staff',
            roleKey: 'STAFF_GUDANG',
            warehouseIds: [2],
            isStaff: true,
            permissions: ['dashboard:view', 'stock:view', 'inout_tag:transfer'],
        });

        const result = await createTag(validPayload);
        expect(result.success).toBe(false);
        expect(result.error).toContain('tidak memiliki izin untuk membuat InOut Tag');
        expect(mockSqlExecute).not.toHaveBeenCalled();
    });

    it('denies TEKNISI without inout_tag:create permission', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '16881081',
            role: 'Teknisi',
            roleKey: 'TEKNISI',
            warehouseIds: [],
            isStaff: false,
            permissions: ['dashboard:view', 'stock:view', 'return:create'],
        });

        const result = await createTag(validPayload);
        expect(result.success).toBe(false);
        expect(result.error).toContain('tidak memiliki izin');
        expect(mockSqlExecute).not.toHaveBeenCalled();
    });

    it('denies scoped PEJABAT_BRANCH when neither fromWhId nor toWhId is in branch scope', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '20890186',
            role: 'Officer 3',
            roleKey: 'PEJABAT_BRANCH',
            warehouseIds: [1, 2, 3, 4, 5],
            isStaff: false,
            permissions: ['inout_tag:create', 'inout_tag:approve_branch'],
        });

        const result = await createTag({ ...validPayload, fromWhId: 7, toWhId: 6 });
        expect(result.success).toBe(false);
        expect(result.error).toContain('tidak memiliki akses ke gudang asal maupun gudang tujuan');
        expect(mockSqlExecute).not.toHaveBeenCalled();
    });

    it('allows PEJABAT_BRANCH with inout_tag:create for Vendor (7) to scoped warehouse (2)', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '20890186',
            role: 'Officer 3',
            roleKey: 'PEJABAT_BRANCH',
            warehouseIds: [1, 2, 3, 4, 5],
            isStaff: false,
            permissions: ['inout_tag:create', 'inout_tag:approve_branch'],
        });

        const result = await createTag(validPayload);
        expect(result.success).toBe(true);
        expect(result.id_trx).toBe('TRX-TAG-VDRS-GSK-26120158');
        expect(mockSqlExecute).toHaveBeenCalled();
    });

    it('allows SuperUser override to create tag', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '906627',
            role: 'SuperUser',
            roleKey: null,
            warehouseIds: [],
            isStaff: false,
            isSuperUser: true,
            permissions: ['*'],
        });

        const result = await createTag({ ...validPayload, fromWhId: 7, toWhId: 6 });
        expect(result.success).toBe(true);
        expect(mockSqlExecute).toHaveBeenCalled();
    });
});

describe('updateTag authorization', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockCheckAndStoreIdempotency.mockImplementation((_key, data, cb) =>
            cb(data).then((res: any) => ({ isDuplicate: false, result: res }))
        );
        mockSqlExecute.mockResolvedValue({ rows: [] });
    });

    it('accepts partial quantities with zero on an individual item', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: 'ADM001',
            role: 'Administrator',
            warehouseIds: [],
            isStaff: false,
        });

        const result = await updateTag({
            headerId: 101,
            actionType: 'accept',
            actionId: 'ACC-PARTIAL',
            items: [
                { designator_id: 166, qty: 5 },
                { designator_id: 167, qty: 0 },
            ],
            idemKey: 'idem-partial-accept',
        });

        expect(result.success).toBe(true);
        expect(mockSqlExecute).toHaveBeenCalled();
    });

    it('rejects accept when every item quantity is zero', async () => {
        const result = await updateTag({
            headerId: 101,
            actionType: 'accept',
            actionId: 'ACC-ZERO',
            items: [{ designator_id: 166, qty: 0 }],
            idemKey: 'idem-zero-accept',
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('Minimal 1 item harus memiliki qty > 0');
        expect(mockGetSessionUser).not.toHaveBeenCalled();
    });

    it('rejects zero quantity for request and send actions', async () => {
        for (const actionType of ['request', 'send'] as const) {
            const result = await updateTag({
                headerId: 101,
                actionType,
                actionId: `${actionType.toUpperCase()}-ZERO`,
                items: [{ designator_id: 166, qty: 0 }],
                idemKey: `idem-${actionType}-zero`,
            });

            expect(result.success).toBe(false);
            expect(result.error).toContain('Qty harus lebih dari 0');
        }
        expect(mockGetSessionUser).not.toHaveBeenCalled();
    });

    it('denies Staff attempting to perform request action', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '21980128',
            role: 'Staff',
            warehouseIds: [1],
            isStaff: true,
        });

        const result = await updateTag({
            headerId: 101,
            actionType: 'request',
            actionId: 'REQ-123',
            items: [{ designator_id: 166, qty: 1 }],
            idemKey: 'idem-test-1',
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('Staff tidak dapat melakukan Request ID');
    });

    it('denies Staff if not PIC of receiving warehouse when accepting tag', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '99999999', // Different NIK
            role: 'Staff',
            warehouseIds: [99],
            isStaff: true,
        });

        mockDbExecuteTakeFirst.mockResolvedValue({
            from_wh_id: 6,
            to_wh_id: 1,
            from_pic_1: null,
            from_pic_2: null,
            to_pic_1: '21980128',
            to_pic_2: null,
        });

        const result = await updateTag({
            headerId: 101,
            actionType: 'accept',
            actionId: 'ACC-123',
            items: [{ designator_id: 166, qty: 1 }],
            idemKey: 'idem-test-2',
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('hanya PIC gudang penerima');
    });

    it('permits Karangpilang PIC (21980128) to submit Accept ID for receiving warehouse (WH 1)', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '21980128',
            role: 'Staff',
            warehouseIds: [1],
            isStaff: true,
        });

        mockDbExecuteTakeFirst.mockResolvedValue({
            from_wh_id: 6,
            to_wh_id: 1,
            from_pic_1: null,
            from_pic_2: null,
            to_pic_1: '21980128',
            to_pic_2: null,
        });

        const result = await updateTag({
            headerId: 101,
            actionType: 'accept',
            actionId: 'ACC-26100082-OK',
            items: [{ designator_id: 166, qty: 1 }],
            idemKey: 'idem-test-3',
        });

        expect(result.success).toBe(true);
        expect(mockSqlExecute).toHaveBeenCalled();
    });

    it('permits Admin user to update any action without restriction', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: 'ADM001',
            role: 'Administrator',
            warehouseIds: [],
            isStaff: false,
        });

        const result = await updateTag({
            headerId: 101,
            actionType: 'accept',
            actionId: 'ACC-ADMIN',
            items: [{ designator_id: 166, qty: 1 }],
            idemKey: 'idem-test-4',
        });

        expect(result.success).toBe(true);
    });

    it('denies TEKNISI and roles without inout_tag update RBAC permission', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '16881081',
            role: 'Teknisi',
            roleKey: 'TEKNISI',
            warehouseIds: [],
            isStaff: false,
            permissions: ['dashboard:view', 'stock:view'],
        });

        const result = await updateTag({
            headerId: 101,
            actionType: 'accept',
            actionId: 'ACC-TEK',
            items: [{ designator_id: 166, qty: 1 }],
            idemKey: 'idem-test-tek',
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('tidak memiliki izin');
        expect(mockSqlExecute).not.toHaveBeenCalled();
    });

    it('denies Staff when inout_tag:transfer permission is missing in RBAC', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '21980128',
            role: 'Staff',
            roleKey: 'STAFF_GUDANG',
            warehouseIds: [1],
            isStaff: true,
            permissions: ['dashboard:view', 'stock:view'],
        });

        const result = await updateTag({
            headerId: 101,
            actionType: 'accept',
            actionId: 'ACC-NO-PERM',
            items: [{ designator_id: 166, qty: 1 }],
            idemKey: 'idem-test-noperm',
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('tidak memiliki izin');
        expect(mockSqlExecute).not.toHaveBeenCalled();
    });

    it('denies scoped PEJABAT_BRANCH when updating tag outside assigned branch warehouses', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '20890186',
            role: 'Officer 3',
            roleKey: 'PEJABAT_BRANCH',
            warehouseIds: [1, 2, 3, 4, 5],
            isStaff: false,
            permissions: ['inout_tag:create', 'inout_tag:approve_branch'],
        });

        mockDbExecuteTakeFirst.mockResolvedValue({
            from_wh_id: 7,
            to_wh_id: 6,
            from_pic_1: null,
            from_pic_2: null,
            to_pic_1: null,
            to_pic_2: null,
        });

        const result = await updateTag({
            headerId: 101,
            actionType: 'send',
            actionId: 'SND-OUT-SCOPE',
            items: [{ designator_id: 166, qty: 1 }],
            idemKey: 'idem-test-scope',
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('di luar cakupan wilayah');
        expect(mockSqlExecute).not.toHaveBeenCalled();
    });
});

describe('cancelTag validation and authorization', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockSqlExecute.mockResolvedValue({ rows: [] });
    });

    it('rejects cancellation when notes is less than 5 characters', async () => {
        const result = await cancelTag(101, 'bat', 'inout');
        expect(result.success).toBe(false);
        expect(result.error).toContain('Alasan pembatalan minimal 5 karakter');
        expect(mockGetSessionUser).not.toHaveBeenCalled();
    });

    it('rejects cancellation when notes is whitespace only', async () => {
        const result = await cancelTag(101, '    ', 'inout');
        expect(result.success).toBe(false);
        expect(result.error).toContain('Alasan pembatalan minimal 5 karakter');
        expect(mockGetSessionUser).not.toHaveBeenCalled();
    });

    it('permits Admin to cancel tag with valid notes', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: 'ADM001',
            role: 'Administrator',
            warehouseIds: [],
            isStaff: false,
        });

        const result = await cancelTag(101, 'Salah input alokasi gudang tujuan', 'inout');
        expect(result.success).toBe(true);
        expect(mockSqlExecute).toHaveBeenCalled();
        const call = mockSqlCalls.at(-1);
        expect(call?.strings.join('?')).toContain('CALL inventory.sp_cancel_inout_tag');
        expect(call?.values).toEqual([101, 'inout', 'Salah input alokasi gudang tujuan', 'ADM001']);
    });

    it('blocks cancellation when rate limit is exceeded', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: 'ADM001',
            role: 'Administrator',
            warehouseIds: [],
            isStaff: false,
        });
        mockRateLimit.mockResolvedValueOnce({ success: false, remaining: 0, reset: 60 });

        const result = await cancelTag(101, 'Salah input alokasi gudang tujuan', 'inout');
        expect(result.success).toBe(false);
        expect(result.error).toContain('Terlalu banyak permintaan pembatalan tag');
        expect(mockSqlExecute).not.toHaveBeenCalled();
    });
});
