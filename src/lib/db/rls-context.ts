import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool, PoolClient } from 'pg';
import {
    type AuthorizationUser,
    canAccessManagement,
    resolveWarehouseScope,
} from '@/lib/policies';

export interface DbRlsContext {
    strict: boolean;
    workerMode: boolean;
    scopeAll: boolean;
    isAdmin: boolean;
    warehouseIds: number[];
    currentUserId: string;
}

export type DbRlsContextInput = Partial<Omit<DbRlsContext, 'warehouseIds'>> & {
    warehouseIds?: ReadonlyArray<number | string>;
};

export type RlsUserLike = AuthorizationUser & {
    userId?: string;
    id?: string;
};

type ConnectCallback = (
    err: Error | undefined,
    client: PoolClient | undefined,
    done: (release?: Error | boolean) => void
) => void;

const UNSCOPED_SIGNATURE = 'UNSCOPED';
const RLS_PROXY_SYMBOL = Symbol.for('mtms.db.rlsPoolProxyInstalled');

const APPLY_RLS_GUCS_SQL = `
SELECT
    set_config('app.rls_strict', $1::text, false),
    set_config('app.worker_mode', $2::text, false),
    set_config('app.scope_all', $3::text, false),
    set_config('app.is_admin', $4::text, false),
    set_config('app.warehouse_ids', $5::text, false),
    set_config('app.current_user_id', $6::text, false)
`;

const CLEAR_RLS_GUCS_SQL = `
SELECT
    set_config('app.rls_strict', 'false', false),
    set_config('app.worker_mode', 'false', false),
    set_config('app.scope_all', 'false', false),
    set_config('app.is_admin', 'false', false),
    set_config('app.warehouse_ids', '', false),
    set_config('app.current_user_id', '', false)
`;

declare global {
    // eslint-disable-next-line no-var
    var __mtms_db_rls_als: AsyncLocalStorage<DbRlsContext | undefined> | undefined;
}

const rlsStorage: AsyncLocalStorage<DbRlsContext | undefined> =
    globalThis.__mtms_db_rls_als ?? new AsyncLocalStorage<DbRlsContext | undefined>();

if (!globalThis.__mtms_db_rls_als) {
    globalThis.__mtms_db_rls_als = rlsStorage;
}

export function normalizeWarehouseIds(ids?: ReadonlyArray<number | string>): number[] {
    if (!ids || ids.length === 0) return [];
    const unique = new Set<number>();
    for (const raw of ids) {
        const parsed = typeof raw === 'number' ? raw : Number(String(raw).trim());
        if (Number.isSafeInteger(parsed) && parsed > 0) {
            unique.add(parsed);
        }
    }
    return Array.from(unique).sort((a, b) => a - b);
}

export function buildDbRlsContext(input?: DbRlsContextInput): DbRlsContext {
    return {
        strict: input?.strict ?? true,
        workerMode: Boolean(input?.workerMode),
        scopeAll: Boolean(input?.scopeAll),
        isAdmin: Boolean(input?.isAdmin),
        warehouseIds: normalizeWarehouseIds(input?.warehouseIds),
        currentUserId: String(input?.currentUserId ?? '').trim(),
    };
}

export function buildDbRlsContextFromUser(
    user: RlsUserLike,
    options?: { strict?: boolean }
): DbRlsContext {
    const scope = resolveWarehouseScope(user);
    const currentUserId = String(user.userId ?? user.id ?? user.nik ?? '').trim();

    return buildDbRlsContext({
        strict: options?.strict ?? true,
        workerMode: false,
        scopeAll: scope.kind === 'all',
        isAdmin: canAccessManagement(user),
        warehouseIds: scope.kind === 'scoped' ? scope.ids : [],
        currentUserId,
    });
}

export function serializeGucValues(
    context?: DbRlsContext
): [string, string, string, string, string, string] {
    if (!context) {
        return ['false', 'false', 'false', 'false', '', ''];
    }
    return [
        context.strict ? 'true' : 'false',
        context.workerMode ? 'true' : 'false',
        context.scopeAll ? 'true' : 'false',
        context.isAdmin ? 'true' : 'false',
        context.warehouseIds.join(','),
        context.currentUserId,
    ];
}

export function getRlsSignature(context?: DbRlsContext): string {
    if (!context) return UNSCOPED_SIGNATURE;
    return serializeGucValues(context).join('|');
}

export function getDbRlsContext(): DbRlsContext | undefined {
    return rlsStorage.getStore();
}

export function runWithDbRlsContext<T>(
    context: DbRlsContextInput | undefined,
    fn: () => T
): T {
    if (context === undefined) {
        return rlsStorage.run(undefined, fn);
    }
    return rlsStorage.run(buildDbRlsContext(context), fn);
}

export function runWithUserRlsContext<T>(user: RlsUserLike, fn: () => T): T {
    return rlsStorage.run(buildDbRlsContextFromUser(user), fn);
}

export function runWithWorkerRlsContext<T>(fn: () => T, actorId = 'system-worker'): T {
    return rlsStorage.run(
        buildDbRlsContext({
            strict: true,
            workerMode: true,
            scopeAll: true,
            isAdmin: true,
            warehouseIds: [],
            currentUserId: actorId,
        }),
        fn
    );
}

export function installRlsPoolProxy(pool: Pool): Pool {
    if (!pool || typeof pool.connect !== 'function') {
        return pool;
    }

    const tagged = pool as Pool & { [RLS_PROXY_SYMBOL]?: boolean };
    if (tagged[RLS_PROXY_SYMBOL]) {
        return pool;
    }

    const clientRlsSignatures = new WeakMap<PoolClient, string>();
    const origConnect = pool.connect.bind(pool) as () => Promise<PoolClient>;

    async function syncClientRlsGucs(
        client: PoolClient,
        context: DbRlsContext | undefined
    ): Promise<void> {
        const targetSig = getRlsSignature(context);
        const prevSig = clientRlsSignatures.get(client);

        if (context === undefined) {
            if (prevSig === undefined || prevSig === UNSCOPED_SIGNATURE) {
                return;
            }
            await client.query(CLEAR_RLS_GUCS_SQL);
            clientRlsSignatures.set(client, UNSCOPED_SIGNATURE);
            return;
        }

        if (prevSig === targetSig) {
            return;
        }

        await client.query(APPLY_RLS_GUCS_SQL, serializeGucValues(context));
        clientRlsSignatures.set(client, targetSig);
    }

    function wrappedConnect(): Promise<PoolClient>;
    function wrappedConnect(cb: ConnectCallback): void;
    function wrappedConnect(cb?: ConnectCallback): Promise<PoolClient> | undefined {
        // Capture ALS context synchronously before awaiting origConnect() so queued pool
        // waiters pulsing under another request's callback cannot bleed context.
        const targetContext = getDbRlsContext();

        const prepareClient = async (): Promise<PoolClient> => {
            const client = await origConnect();
            try {
                await syncClientRlsGucs(client, targetContext);
                return client;
            } catch (err) {
                try {
                    client.release(true);
                } catch {
                    // Best-effort destruction of broken/unconfigured client
                }
                throw err;
            }
        };

        if (typeof cb === 'function') {
            prepareClient().then(
                (client) => cb(undefined, client, (releaseArg) => client.release(releaseArg)),
                (err) => cb(err instanceof Error ? err : new Error(String(err)), undefined, () => {})
            );
            return undefined;
        }

        return prepareClient();
    }

    pool.connect = wrappedConnect as Pool['connect'];
    tagged[RLS_PROXY_SYMBOL] = true;
    return pool;
}
