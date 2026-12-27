import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    type AuthorizationUser,
    canAccessManagement,
    canAccessReturnWarehouse,
    canAccessTechnicianManagement,
    canAccessWarehouse,
    canApproveStockOpname,
    canCancelInOutTag,
    canCreateInOutTag,
    canManageScmtSync,
    canPerformInOutTagUpdate,
    canSyncStock,
    canUpdateInOutTag,
    resolveWarehouseScope,
    warehouseScope,
} from '@/lib/policies';
import { resolveNteWarehouseAccess } from '@/lib/nte-stock-scope';

const mockDbExecuteTakeFirst = vi.fn();
const mockDbExecute = vi.fn();
const mockInsertExecute = vi.fn();
const mockRunWithDbRlsContext = vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn());

vi.mock('@/lib/db/db', () => {
    const createSelectChain = () => ({
        leftJoin: vi.fn().mockReturnThis(),
        innerJoin: vi.fn().mockReturnThis(),
        select: vi.fn().mockReturnThis(),
        selectAll: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        executeTakeFirst: mockDbExecuteTakeFirst,
        execute: mockDbExecute,
    });
    return {
        pool: { query: vi.fn() },
        db: {
            selectFrom: vi.fn(() => createSelectChain()),
            insertInto: vi.fn(() => ({
                values: vi.fn().mockReturnThis(),
                execute: mockInsertExecute,
            })),
            updateTable: vi.fn(() => ({
                set: vi.fn().mockReturnThis(),
                where: vi.fn().mockReturnThis(),
                execute: vi.fn().mockResolvedValue({}),
            })),
            deleteFrom: vi.fn(() => ({
                where: vi.fn().mockReturnThis(),
                execute: vi.fn().mockResolvedValue({}),
            })),
        },
    };
});

vi.mock('@/lib/db/rls-context', () => ({
    runWithDbRlsContext: (ctx: unknown, fn: () => Promise<unknown>) =>
        mockRunWithDbRlsContext(ctx, fn),
}));

vi.mock('@/lib/security/auth-audit.service', () => ({
    logAuthEvent: vi.fn().mockResolvedValue(undefined),
}));

describe('SuperUser unrestricted access across policies, API, MFA devices, and user admin', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv('SUPERUSER_EMAIL', 'super@telkomakses.co.id');
        vi.stubEnv('SUPERUSER_NIK', '906627');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('bypasses every policy guard even if synthetic user flags look restricted', () => {
        const superUser: AuthorizationUser = {
            nik: '906627',
            role: 'Staff',
            isStaff: true,
            isSuperUser: true,
            roleKey: 'STAFF_GUDANG',
            warehouseIds: [],
            permissions: [],
        };

        const header = {
            from_wh_id: 1,
            to_wh_id: 2,
            from_pic_1: 'OTHER',
            from_pic_2: null,
            to_pic_1: 'OTHER2',
            to_pic_2: null,
            end_status: 'closed',
        };

        expect(warehouseScope(superUser, 'always')).toBeNull();
        expect(resolveWarehouseScope(superUser)).toEqual({ kind: 'all' });
        expect(resolveNteWarehouseAccess(superUser)).toEqual({
            kind: 'all',
            warehouseIds: null,
            includeUnmappedDistrict: true,
            isStaff: false,
        });
        expect(canUpdateInOutTag(superUser, header, 'send')).toBe(true);
        expect(canUpdateInOutTag(superUser, header, 'accept')).toBe(true);
        expect(canCancelInOutTag(superUser, header, false)).toBe(true);
        expect(canCancelInOutTag(superUser, header, true)).toBe(true);
        expect(canAccessWarehouse(superUser, 99)).toBe(true);
        expect(canAccessReturnWarehouse(superUser, 1, 2)).toBe(true);
        expect(canAccessManagement(superUser)).toBe(true);
        expect(canAccessTechnicianManagement(superUser)).toBe(true);
        expect(canApproveStockOpname(superUser)).toBe(true);
        expect(canCreateInOutTag(superUser)).toBe(true);
        expect(canPerformInOutTagUpdate(superUser)).toBe(true);
        expect(canSyncStock(superUser)).toBe(true);
        expect(canManageScmtSync(superUser)).toBe(true);
    });

    it('gives SuperUser full warehouse access on /api/v1/stock regardless of HR Staff level', async () => {
        const { getStockBalancesForApiUser } = await import('@/lib/services/stock-api.service');

        mockDbExecute.mockResolvedValueOnce([
            {
                branch: 'GRESIK',
                warehouse: 'WH GRESIK',
                material_code: 'MAT-01',
                designator: 'ONT',
                qty_stock: 10,
            },
        ]);

        const rows = await getStockBalancesForApiUser({
            id: 'su-1',
            nik: '906627',
            email: 'super@telkomakses.co.id',
        });

        expect(rows).toHaveLength(1);
        expect(mockRunWithDbRlsContext).toHaveBeenCalledWith(
            expect.objectContaining({
                strict: true,
                scopeAll: true,
                isAdmin: true,
                warehouseIds: [],
                currentUserId: 'su-1',
            }),
            expect.any(Function)
        );
    });

    it('allows SuperUser unlimited trusted devices when bypassDeviceLimit is true', async () => {
        const { checkAndRegisterDevice } = await import('@/lib/security/trusted-device.service');

        mockDbExecute.mockResolvedValueOnce([
            { id: 'd1', device_fingerprint: 'fp-1' },
            { id: 'd2', device_fingerprint: 'fp-2' },
            { id: 'd3', device_fingerprint: 'fp-3' },
            { id: 'd4', device_fingerprint: 'fp-4' },
        ]);
        mockInsertExecute.mockResolvedValueOnce({});

        const result = await checkAndRegisterDevice({
            userId: 'su-1',
            deviceFingerprint: 'fp-5-new-device',
            nik: '906627',
            bypassDeviceLimit: true,
        });

        expect(result.allowed).toBe(true);
        expect(result.isNew).toBe(true);
        expect(mockInsertExecute).toHaveBeenCalledTimes(1);
    });
});
