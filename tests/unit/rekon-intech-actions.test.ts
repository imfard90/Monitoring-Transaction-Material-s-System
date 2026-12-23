import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetSessionNik = vi.fn();
const mockCheckAndStoreIdempotency = vi.fn();
const mockSubmitRekonIntechRepo = vi.fn();
const mockDbExecuteTakeFirst = vi.fn();
const mockDbExecute = vi.fn();
const mockSqlExecute = vi.fn();
const mockRevalidatePath = vi.fn();

vi.mock('next/cache', () => ({
    revalidatePath: (path: string) => mockRevalidatePath(path),
}));

const mockGetSessionUser = vi.fn();

vi.mock('@/lib/auth-server', () => ({
    getSessionNik: () => mockGetSessionNik(),
    getSessionUser: () => mockGetSessionUser(),
}));

vi.mock('@/lib/security/idempotency', () => ({
    checkAndStoreIdempotency: (key: string, data: any, callback: any) =>
        mockCheckAndStoreIdempotency(key, data, callback),
}));

vi.mock('@/lib/repositories', () => ({
    createInventoryRepository: () => ({
        submitRekonIntech: (params: any) => mockSubmitRekonIntechRepo(params),
        generateTrxUsedSeq: vi.fn().mockResolvedValue('0005'),
    }),
}));

const mockWoLensaExecute = vi.fn();
const mockRekonLensaUsedExecute = vi.fn();

const createIntechSelectFrom = (table: string) => ({
    select: vi.fn(() => ({
        where: vi.fn(() => ({
            where: vi.fn().mockReturnThis(),
            executeTakeFirst: mockDbExecuteTakeFirst,
            execute:
                table === 'inventory.wo_lensa_header'
                    ? mockWoLensaExecute
                    : table === 'inventory.rekon_used_header'
                      ? mockRekonLensaUsedExecute
                      : mockDbExecute,
        })),
    })),
});

vi.mock('@/lib/db/db', () => ({
    db: {
        selectFrom: vi.fn((table: string) => createIntechSelectFrom(table)),
        transaction: () => ({
            execute: async (cb: any) =>
                cb({
                    selectFrom: vi.fn((table: string) => createIntechSelectFrom(table)),
                }),
        }),
    },
}));

vi.mock('kysely', () => {
    const fakeSql = Object.assign(
        (strings: TemplateStringsArray, ...values: any[]) => ({
            strings,
            values,
            execute: mockSqlExecute,
        }),
        {
            ref: vi.fn((col: string) => col),
            raw: vi.fn((s: string) => s),
        }
    );
    return {
        sql: fakeSql,
    };
});

vi.mock('@/lib/logger', () => ({
    actionLogger: {
        error: vi.fn(),
    },
}));

const { submitRekonIntech } = await import(
    '@/app/(DashboardLayout)/form/rekon-intech/_actions/rekon-actions'
);

describe('rekon-intech-actions Unit Tests', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetSessionNik.mockResolvedValue('STAFF_01');
        mockGetSessionUser.mockResolvedValue({
            nik: 'STAFF_01',
            role: 'Admin',
            isStaff: false,
            warehouseIds: [],
        });
        mockCheckAndStoreIdempotency.mockImplementation((_key, data, cb) =>
            cb(data).then((res: any) => ({ isDuplicate: false, result: res }))
        );
        mockDbExecuteTakeFirst.mockResolvedValue(null);
        mockWoLensaExecute.mockResolvedValue([]); // No wo_lensa_header conflict
        mockRekonLensaUsedExecute.mockResolvedValue([]); // No rekon_used_header conflict
        mockDbExecute.mockResolvedValue([]); // No existing WO numbers
        mockSqlExecute.mockResolvedValue({ rows: [{ seq: '0005' }] });
        mockSubmitRekonIntechRepo.mockResolvedValue({ rows: [] });
    });

    const validItem = {
        sap_out_id: '1',
        id_trx: 'TRX-OUT-01',
        sap_number: 'SAP-101',
        name_sa: 'SA-SBY',
        name_wh: 'WH-KP',
        designator_id: 10,
        sap_out_item_id: '100',
        qty: 2,
        wo_type: 'psb',
        wo_number: 'WO-2026-001',
        notes: 'Catatan rekon',
    };

    it('rejects when idemKey is empty', async () => {
        const res = await submitRekonIntech('TKN01', [validItem], '');
        expect(res.success).toBe(false);
        expect(res.error).toContain('Idempotency key required');
    });

    it('rejects when items array is empty', async () => {
        const res = await submitRekonIntech('TKN01', [], 'idem-key-1');
        expect(res.success).toBe(false);
        expect(res.error).toContain('Invalid input data');
    });

    it('blocks submission if WO is managed by Rekon Lensa', async () => {
        mockWoLensaExecute.mockResolvedValueOnce([{ wo_number: 'WO-2026-001', rekon_check: true }]);

        const res = await submitRekonIntech('TKN01', [validItem], 'idem-key-2');
        expect(res.success).toBe(false);
        expect(res.error).toContain('sudah direkon melalui Rekon Lensa');
    });

    it('blocks submission if WO already exists in rekon_used_header', async () => {
        mockWoLensaExecute.mockResolvedValueOnce([]);
        mockRekonLensaUsedExecute.mockResolvedValueOnce([{ wo_number: 'WO-2026-001' }]);

        const res = await submitRekonIntech('TKN01', [validItem], 'idem-key-2b');
        expect(res.success).toBe(false);
        expect(res.error).toContain('sudah direkon melalui Rekon Lensa');
    });

    it('blocks submission if WO already exists in transaction_used_header', async () => {
        mockWoLensaExecute.mockResolvedValueOnce([]);
        mockDbExecute.mockResolvedValueOnce([{ wo_number: 'WO-2026-001' }]);

        const res = await submitRekonIntech('TKN01', [validItem], 'idem-key-3');
        expect(res.success).toBe(false);
        expect(res.error).toContain('sudah pernah digunakan');
    });

    it('successfully calls repository submitRekonIntech on valid payload', async () => {
        const res = await submitRekonIntech('TKN01', [validItem], 'idem-key-4');

        expect(res.success).toBe(true);
        expect(mockSubmitRekonIntechRepo).toHaveBeenCalledTimes(1);
        expect(mockSubmitRekonIntechRepo).toHaveBeenCalledWith(
            expect.objectContaining({
                nik: 'TKN01',
                sapOutId: '1',
                woNumber: 'WO-2026-001',
                createdBy: 'STAFF_01',
            })
        );
        expect(mockRevalidatePath).toHaveBeenCalledWith('/form/rekon-intech');
    });

    it('normalizes wo_type casing and whitespace before passing to repository', async () => {
        const itemWithUppercaseWoType = {
            ...validItem,
            wo_type: 'Lintas Arta',
        };

        const res = await submitRekonIntech('TKN01', [itemWithUppercaseWoType], 'idem-key-5');

        expect(res.success).toBe(true);
        expect(mockSubmitRekonIntechRepo).toHaveBeenCalledWith(
            expect.objectContaining({
                woType: 'lintas_arta',
            })
        );
    });

    it('accepts "project" as a valid wo_type and passes it normalized to repository', async () => {
        const itemWithProjectWoType = {
            ...validItem,
            wo_type: 'project',
        };

        const res = await submitRekonIntech('TKN01', [itemWithProjectWoType], 'idem-key-7');

        expect(res.success).toBe(true);
        expect(mockSubmitRekonIntechRepo).toHaveBeenCalledWith(
            expect.objectContaining({
                woType: 'project',
            })
        );
    });

    it('accepts mixed-case "Project" wo_type and normalizes to lowercase', async () => {
        const itemWithMixedProjectType = {
            ...validItem,
            wo_type: 'Project',
        };

        const res = await submitRekonIntech('TKN01', [itemWithMixedProjectType], 'idem-key-8');

        expect(res.success).toBe(true);
        expect(mockSubmitRekonIntechRepo).toHaveBeenCalledWith(
            expect.objectContaining({
                woType: 'project',
            })
        );
    });

    it('rejects wo_number longer than 50 characters', async () => {
        const itemWithLongWoNumber = {
            ...validItem,
            wo_number: `WO-${'A'.repeat(50)}`, // 53 characters total
        };

        const res = await submitRekonIntech('TKN01', [itemWithLongWoNumber], 'idem-key-9');
        expect(res.success).toBe(false);
        expect(res.error).toContain('Invalid input data');
    });

    it('accepts wo_number of exactly 50 characters', async () => {
        const itemWithMaxWoNumber = {
            ...validItem,
            wo_number: 'W'.repeat(50), // exactly 50 characters
        };

        const res = await submitRekonIntech('TKN01', [itemWithMaxWoNumber], 'idem-key-10');
        expect(res.success).toBe(true);
        expect(mockSubmitRekonIntechRepo).toHaveBeenCalledWith(
            expect.objectContaining({
                woNumber: 'W'.repeat(50),
            })
        );
    });

    it('rejects when wo_type is empty', async () => {
        const itemWithEmptyWoType = {
            ...validItem,
            wo_type: '',
        };

        const res = await submitRekonIntech('TKN01', [itemWithEmptyWoType], 'idem-key-6');
        expect(res.success).toBe(false);
        expect(res.error).toContain('Invalid input data');
    });

    it('rejects submission if Staff has no assigned warehouses (fail-closed)', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: 'STAFF_02',
            role: 'Staff',
            isStaff: true,
            warehouseIds: [],
        });

        const res = await submitRekonIntech('TKN01', [validItem], 'idem-key-staff-fail');
        expect(res.success).toBe(false);
        expect(res.error).toContain('Akses ditolak: Anda tidak memiliki akses ke gudang manapun');
    });

    it('rejects submission if Staff attempts to reconcile technician not registered in assigned warehouse', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: 'STAFF_03',
            role: 'Staff',
            isStaff: true,
            warehouseIds: [1, 2],
        });
        mockDbExecuteTakeFirst.mockResolvedValueOnce({ wh_id: 99 }); // Technician registered in WH 99

        const res = await submitRekonIntech('TKN01', [validItem], 'idem-key-staff-diff-wh');
        expect(res.success).toBe(false);
        expect(res.error).toContain(
            'Akses ditolak: Teknisi bukan terdaftar di gudang wewenang Anda'
        );
    });

    it('rejects submission if Staff attempts to reconcile SAP Out not belonging to technician', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: 'STAFF_03',
            role: 'Staff',
            isStaff: true,
            warehouseIds: [1, 2],
        });
        mockDbExecuteTakeFirst.mockResolvedValueOnce({ wh_id: 1 }); // Technician registered in WH 1
        mockDbExecute.mockResolvedValueOnce([]); // No matching valid headers for technician

        const res = await submitRekonIntech('TKN01', [validItem], 'idem-key-staff-diff-tech');
        expect(res.success).toBe(false);
        expect(res.error).toContain('Akses ditolak: Sebagian transaksi bukan milik teknisi ini');
    });

    it('allows Staff to reconcile cross-warehouse SAP Out for technician registered in their warehouse', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: 'STAFF_03',
            role: 'Staff',
            isStaff: true,
            warehouseIds: [1], // Staff from WH 1
        });
        // Technician registered in WH 1
        mockDbExecuteTakeFirst.mockResolvedValueOnce({ wh_id: 1 });
        // Valid header matching technician (from another warehouse e.g. WH 2)
        mockDbExecute.mockResolvedValueOnce([{ id: '1' }]);
        // No duplicate WOs
        mockDbExecute.mockResolvedValueOnce([]);

        const res = await submitRekonIntech('TKN01', [validItem], 'idem-key-staff-cross');
        expect(res.success).toBe(true);
        expect(mockSubmitRekonIntechRepo).toHaveBeenCalled();
    });
});
