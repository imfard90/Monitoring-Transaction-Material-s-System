import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetSessionNik = vi.fn();
const mockGetSessionUser = vi.fn();
const mockCheckAndStoreIdempotency = vi.fn();
const mockRecordRekonLensa = vi.fn();
const mockGenerateTrxUsedLensaSeq = vi.fn();
const mockMarkWoLensaReconciled = vi.fn();
const mockDbExecuteTakeFirst = vi.fn();
const mockDbExecute = vi.fn();
const mockRekonUsedExecute = vi.fn();
const mockTrxExecuteQuery = vi.fn();
const mockRevalidatePath = vi.fn();

vi.mock('next/cache', () => ({
    revalidatePath: (path: string) => mockRevalidatePath(path),
}));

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
        recordRekonLensa: (params: any) => mockRecordRekonLensa(params),
        generateTrxUsedLensaSeq: () => mockGenerateTrxUsedLensaSeq(),
        markWoLensaReconciled: (pemakaianId: string) => mockMarkWoLensaReconciled(pemakaianId),
    }),
}));

const createChain = (executeFn = mockDbExecute) => {
    const chain: any = {
        select: vi.fn(() => chain),
        selectAll: vi.fn(() => chain),
        where: vi.fn(() => chain),
        orderBy: vi.fn(() => chain),
        groupBy: vi.fn(() => chain),
        execute: (...args: any[]) => executeFn(...args),
        executeTakeFirst: (...args: any[]) => mockDbExecuteTakeFirst(...args),
    };
    return chain;
};

vi.mock('@/lib/db/db', () => ({
    db: {
        selectFrom: () => createChain(mockDbExecute),
        transaction: () => ({
            execute: async (cb: any) =>
                cb({
                    getExecutor: () => ({
                        transformQuery: (node: unknown) => node,
                        compileQuery: () => ({ sql: '', parameters: [], query: {} }),
                        executeQuery: (...args: any[]) => mockTrxExecuteQuery(...args),
                    }),
                    selectFrom: (table: string) => {
                        if (table === 'inventory.materials') {
                            return {
                                select: () => ({
                                    where: () => ({
                                        execute: vi.fn().mockResolvedValue([
                                            { id: 10, code: 'MAT-01' },
                                            { id: 20, code: 'MAT-02' },
                                        ]),
                                    }),
                                }),
                            };
                        }
                        if (table === 'inventory.rekon_used_header') {
                            return createChain(mockRekonUsedExecute);
                        }
                        return createChain(mockDbExecute);
                    },
                }),
        }),
    },
}));

vi.mock('@/lib/logger', () => ({
    actionLogger: {
        error: vi.fn(),
    },
}));

const { submitRekonLensa, getWOLensa } = await import(
    '@/app/(DashboardLayout)/form/rekon-lensa/_actions/rekon-lensa-actions'
);

describe('rekon-lensa-actions Unit Tests', () => {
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
        mockDbExecute.mockResolvedValue([]);
        mockRekonUsedExecute.mockResolvedValue([]);
        mockTrxExecuteQuery.mockResolvedValue({ rows: [] });
        mockGenerateTrxUsedLensaSeq.mockResolvedValue('0012');
        mockRecordRekonLensa.mockResolvedValue({ rows: [] });
        mockMarkWoLensaReconciled.mockResolvedValue(undefined);
    });

    const validItem = {
        sap_out_id: '100',
        sap_number: 'SAP-2026-001',
        name_sa: 'SA-SBY',
        name_wh: 'WH-KAPASARI',
        designator_id: 10,
        sap_out_item_id: '501',
        qty: 1,
        wo_type: 'psb',
        wo_number: 'WO-LENSA-001',
        pemakaian_id: 'PEM-12345',
        notes: 'Rekon lensa test',
    };

    it('rejects when idemKey is empty', async () => {
        const res = await submitRekonLensa('TKN01', [validItem], '');
        expect(res.success).toBe(false);
        expect(res.error).toContain('Idempotency key required');
    });

    it('rejects when items array is empty', async () => {
        const res = await submitRekonLensa('TKN01', [], 'idem-lensa-1');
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

        const res = await submitRekonLensa('TKN01', [validItem], 'idem-lensa-2');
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

        const res = await submitRekonLensa('TKN01', [validItem], 'idem-lensa-3');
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
        mockDbExecute.mockResolvedValueOnce([]); // No valid headers matching technician

        const res = await submitRekonLensa('TKN01', [validItem], 'idem-lensa-3b');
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
        mockDbExecute.mockResolvedValueOnce([{ id: '100' }]);
        // No duplicate WOs
        mockDbExecute.mockResolvedValueOnce([]);

        const res = await submitRekonLensa('TKN01', [validItem], 'idem-lensa-staff-cross');
        expect(res.success).toBe(true);
        expect(mockRecordRekonLensa).toHaveBeenCalled();
    });

    it('blocks submission if WO already exists in transaction_used_header', async () => {
        mockRekonUsedExecute.mockResolvedValueOnce([]);
        mockDbExecute.mockResolvedValueOnce([{ wo_number: 'WO-LENSA-001' }]);

        const res = await submitRekonLensa('TKN01', [validItem], 'idem-lensa-4');
        expect(res.success).toBe(false);
        expect(res.error).toContain('sudah pernah digunakan');
    });

    it('blocks submission if WO or pemakaian_id already exists in rekon_used_header', async () => {
        mockRekonUsedExecute.mockResolvedValueOnce([
            { id_pemakaian: 'PEM-12345', wo_number: 'WO-LENSA-001' },
        ]);

        const res = await submitRekonLensa('TKN01', [validItem], 'idem-lensa-4b');
        expect(res.success).toBe(false);
        expect(res.error).toContain('sudah pernah direkon di Rekon Lensa');
        expect(mockRecordRekonLensa).not.toHaveBeenCalled();
    });

    it('RekonLensaForm passes loading prop to ConfirmDialog to prevent double submit', async () => {
        const fs = await import('node:fs');
        const path = await import('node:path');
        const source = fs.readFileSync(
            path.join(
                process.cwd(),
                'src/app/(DashboardLayout)/form/rekon-lensa/_components/RekonLensaForm.tsx'
            ),
            'utf8'
        );
        expect(source).toMatch(/<ConfirmDialog[\s\S]*loading=\{loading\}/);
        expect(source).toMatch(/isSubmittingRef\.current/);
    });

    it('successfully calls repository recordRekonLensa and markWoLensaReconciled on valid payload', async () => {
        const res = await submitRekonLensa('TKN01', [validItem], 'idem-lensa-5');

        expect(res.success).toBe(true);
        expect(mockGenerateTrxUsedLensaSeq).toHaveBeenCalledTimes(1);
        expect(mockRecordRekonLensa).toHaveBeenCalledWith(
            expect.objectContaining({
                idPemakaian: 'PEM-12345',
                woNumber: 'WO-LENSA-001',
                nikTeknisi: 'TKN01',
                createdBy: 'STAFF_01',
            })
        );
        expect(mockMarkWoLensaReconciled).toHaveBeenCalledWith('PEM-12345');
        expect(mockRevalidatePath).toHaveBeenCalledWith('/form/rekon-lensa');
        expect(mockRevalidatePath).toHaveBeenCalledWith('/apps/hasil-rekon');
    });

    it('detects duplicate idempotency request and returns warning', async () => {
        mockCheckAndStoreIdempotency.mockResolvedValueOnce({
            isDuplicate: true,
            result: null,
        });

        const res = await submitRekonLensa('TKN01', [validItem], 'idem-lensa-6');
        expect(res.success).toBe(false);
        expect(res.error).toContain('Transaksi ganda terdeteksi');
        expect(mockRecordRekonLensa).not.toHaveBeenCalled();
    });

    it('getWOLensa calls getSessionUser and returns empty data when no WOs found', async () => {
        mockDbExecute.mockResolvedValueOnce([]);

        const res = await getWOLensa('TKN01');
        expect(res.success).toBe(true);
        expect(res.data).toEqual([]);
        expect(mockGetSessionUser).toHaveBeenCalled();
    });
});
