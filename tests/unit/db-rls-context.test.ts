import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
    buildDbRlsContextFromUser,
    getDbRlsContext,
    installRlsPoolProxy,
    normalizeWarehouseIds,
    runWithDbRlsContext,
    runWithUserRlsContext,
    runWithWorkerRlsContext,
    serializeGucValues,
} from '@/lib/db/rls-context';

function createFakeClient() {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const client = {
        query: vi.fn(async (sql: string, params?: unknown[]) => {
            queries.push({ sql, params });
            return { rows: [], rowCount: 0 };
        }),
        release: vi.fn(),
        __queries: queries,
    };
    return client as unknown as PoolClient & {
        query: ReturnType<typeof vi.fn>;
        release: ReturnType<typeof vi.fn>;
        __queries: Array<{ sql: string; params?: unknown[] }>;
    };
}

describe('DB RLS Context & Pool Proxy', () => {
    it('normalizes and deduplicates warehouse IDs into sorted safe integers', () => {
        expect(normalizeWarehouseIds([5, '2', 5, -1, 0, 'abc', 1.5, 1])).toEqual([1, 2, 5]);
        expect(normalizeWarehouseIds([])).toEqual([]);
        expect(normalizeWarehouseIds(undefined)).toEqual([]);
    });

    it('serializes unscoped vs strict GUC tuples cleanly', () => {
        expect(serializeGucValues(undefined)).toEqual(['false', 'false', 'false', 'false', '', '']);

        const ctx = buildDbRlsContextFromUser({
            userId: 'usr-101',
            nik: '123456',
            role: 'Staff',
            isStaff: true,
            warehouseIds: [7, 2, 7],
            roleKey: 'STAFF_GUDANG',
            permissions: [],
        });

        expect(ctx).toEqual({
            strict: true,
            workerMode: false,
            scopeAll: false,
            isAdmin: false,
            warehouseIds: [2, 7],
            currentUserId: 'usr-101',
        });

        expect(serializeGucValues(ctx)).toEqual(['true', 'false', 'false', 'false', '2,7', 'usr-101']);
    });

    it('builds fail-closed context for unassigned Staff and scopeAll for non-staff management', () => {
        const unassignedStaff = buildDbRlsContextFromUser({
            nik: '111111',
            role: 'Staff',
            isStaff: true,
            warehouseIds: [],
            roleKey: 'STAFF_GUDANG',
            permissions: [],
        });
        expect(unassignedStaff.scopeAll).toBe(false);
        expect(unassignedStaff.warehouseIds).toEqual([]);
        expect(unassignedStaff.isAdmin).toBe(false);

        const manager = buildDbRlsContextFromUser({
            userId: 'mgr-1',
            nik: '999999',
            role: 'Manager',
            isStaff: false,
            warehouseIds: [],
            permissions: ['users:manage'],
        });
        expect(manager.scopeAll).toBe(true);
        expect(manager.isAdmin).toBe(true);
    });

    it('isolates concurrent AsyncLocalStorage scopes and supports unscoped reset overrides', async () => {
        expect(getDbRlsContext()).toBeUndefined();

        const results = await Promise.all([
            runWithUserRlsContext(
                { nik: 'A', role: 'Staff', isStaff: true, warehouseIds: [1], roleKey: 'STAFF_GUDANG' },
                async () => {
                    await Promise.resolve();
                    const nested = runWithDbRlsContext(undefined, () => getDbRlsContext());
                    return { outer: getDbRlsContext(), nested };
                }
            ),
            runWithUserRlsContext(
                { nik: 'B', role: 'Staff', isStaff: true, warehouseIds: [9], roleKey: 'STAFF_GUDANG' },
                async () => {
                    await Promise.resolve();
                    return getDbRlsContext();
                }
            ),
            runWithWorkerRlsContext(async () => {
                await Promise.resolve();
                return getDbRlsContext();
            }, 'kpro-worker'),
        ]);

        expect(results[0].outer?.warehouseIds).toEqual([1]);
        expect(results[0].nested).toBeUndefined();
        expect(results[1]?.warehouseIds).toEqual([9]);
        expect(results[2]).toEqual({
            strict: true,
            workerMode: true,
            scopeAll: true,
            isAdmin: true,
            warehouseIds: [],
            currentUserId: 'kpro-worker',
        });
        expect(getDbRlsContext()).toBeUndefined();
    });

    it('applies, caches, and clears GUCs across reused pool clients without bleeding state', async () => {
        const sharedClient = createFakeClient();
        const mockConnect = vi.fn(async () => sharedClient);
        const pool = { connect: mockConnect } as unknown as Pool;

        installRlsPoolProxy(pool);
        // Calling twice must be a no-op (no double wrapping)
        const wrappedRef = pool.connect;
        installRlsPoolProxy(pool);
        expect(pool.connect).toBe(wrappedRef);

        // 1. Fresh unscoped checkout (Better Auth baseline) -> zero extra round trips
        const c1 = await pool.connect();
        expect(c1).toBe(sharedClient);
        expect(sharedClient.__queries).toHaveLength(0);

        // 2. Scoped user checkout -> applies all 6 GUCs once
        const staffUser = {
            userId: 'u-staff-2',
            nik: '160002',
            role: 'Staff',
            isStaff: true,
            warehouseIds: [2],
            roleKey: 'STAFF_GUDANG' as const,
            permissions: [],
        };
        await runWithUserRlsContext(staffUser, async () => {
            await pool.connect();
            expect(sharedClient.__queries).toHaveLength(1);
            expect(sharedClient.__queries[0]?.sql).toContain("set_config('app.rls_strict'");
            expect(sharedClient.__queries[0]?.params).toEqual([
                'true',
                'false',
                'false',
                'false',
                '2',
                'u-staff-2',
            ]);

            // 3. Reusing the same client with identical signature skips redundant set_config
            await pool.connect();
            expect(sharedClient.__queries).toHaveLength(1);
        });

        // 4. Subsequent unscoped checkout (Better Auth query) clears stale GUCs first
        await pool.connect();
        expect(sharedClient.__queries).toHaveLength(2);
        expect(sharedClient.__queries[1]?.sql).toContain("set_config('app.rls_strict', 'false', false)");
        expect(sharedClient.__queries[1]?.params).toBeUndefined();

        // 5. Next unscoped checkout skips redundant clear
        await pool.connect();
        expect(sharedClient.__queries).toHaveLength(2);
    });

    it('supports callback-style pool.connect and destroys broken clients on GUC setup error', async () => {
        const callbackClient = createFakeClient();
        const failingClient = createFakeClient();
        failingClient.query.mockRejectedValueOnce(new Error('PG set_config failure'));

        const mockConnect = vi
            .fn()
            .mockResolvedValueOnce(callbackClient)
            .mockResolvedValueOnce(failingClient);
        const pool = { connect: mockConnect } as unknown as Pool;
        installRlsPoolProxy(pool);

        await runWithWorkerRlsContext(async () => {
            await new Promise<void>((resolve, reject) => {
                pool.connect((err, client, done) => {
                    if (err) {
                        reject(err);
                        return;
                    }
                    expect(client).toBe(callbackClient);
                    done();
                    expect(callbackClient.release).toHaveBeenCalledOnce();
                    resolve();
                });
            });

            await expect(pool.connect()).rejects.toThrow('PG set_config failure');
            expect(failingClient.release).toHaveBeenCalledWith(true);
        }, 'scraper-worker');
    });

    it('captures ALS context synchronously before pool waiter resolves', async () => {
        const queuedClient = createFakeClient();
        let resolvePendingConnect!: (client: PoolClient) => void;
        const mockConnect = vi.fn(
            () =>
                new Promise<PoolClient>((resolve) => {
                    resolvePendingConnect = resolve;
                })
        );
        const pool = { connect: mockConnect } as unknown as Pool;
        installRlsPoolProxy(pool);

        // Request A initiates connect() under wh=[42]
        const connectPromise = runWithUserRlsContext(
            { nik: '42', role: 'Staff', isStaff: true, warehouseIds: [42], roleKey: 'STAFF_GUDANG' },
            () => pool.connect()
        );

        // Pool queue resolves later while running inside Request B's worker context
        runWithWorkerRlsContext(() => {
            resolvePendingConnect(queuedClient);
        }, 'other-worker');

        await connectPromise;
        expect(queuedClient.__queries).toHaveLength(1);
        expect(queuedClient.__queries[0]?.params).toEqual([
            'true',
            'false',
            'false',
            'false',
            '42',
            '42',
        ]);
    });
});
