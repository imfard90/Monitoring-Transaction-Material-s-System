import { masterDataLru } from '@/lib/cache/lru-cache';
import { pool } from '@/lib/db/db';
import { dbLogger } from '@/lib/logger';
import { normalizeWarehouseKey } from '@/lib/warehouse-helper';

const WAREHOUSE_ALIAS_CACHE_KEY = 'inventory:warehouse_aliases:v2';

export interface WarehouseAliasDirectory {
    aliasNames: string[];
    groups: string[][];
    canonicalByAliasKey: Record<string, string>;
}

interface AliasRow {
    warehouse_id: number;
    alias_name: string | null;
    master_name: string | null;
}

/**
 * Loads canonical warehouse names and all registered aliases from PostgreSQL
 * (`inventory.warehouse_alias` + `inventory.mas_wh`), cached in L1 LRU for 5 minutes.
 */
export async function getWarehouseAliasDirectory(): Promise<WarehouseAliasDirectory> {
    const cached = masterDataLru.get(WAREHOUSE_ALIAS_CACHE_KEY) as
        | WarehouseAliasDirectory
        | undefined;
    if (cached) {
        return cached;
    }

    if (typeof pool?.query !== 'function') {
        return { aliasNames: [], groups: [], canonicalByAliasKey: {} };
    }

    try {
        const res = await pool.query<AliasRow>(`
            SELECT
                mw.id AS warehouse_id,
                wa.alias_name,
                mw.name AS master_name
            FROM inventory.mas_wh mw
            LEFT JOIN inventory.warehouse_alias wa ON wa.warehouse_id = mw.id
            ORDER BY mw.id ASC, wa.id ASC
        `);

        const rows = res?.rows ?? [];
        if (rows.length === 0) {
            return { aliasNames: [], groups: [], canonicalByAliasKey: {} };
        }

        const grouped = new Map<number, Set<string>>();
        const allAliases = new Set<string>();
        const canonicalByAliasKey: Record<string, string> = {};

        for (const row of rows) {
            const whId = Number(row.warehouse_id);
            let set = grouped.get(whId);
            if (!set) {
                set = new Set<string>();
                grouped.set(whId, set);
            }
            const master = row.master_name?.trim();
            if (master) {
                set.add(master);
                allAliases.add(master);
                canonicalByAliasKey[normalizeWarehouseKey(master)] = master;
            }
            const alias = row.alias_name?.trim();
            if (alias) {
                set.add(alias);
                allAliases.add(alias);
                if (master) {
                    canonicalByAliasKey[normalizeWarehouseKey(alias)] = master;
                }
            }
        }

        const directory: WarehouseAliasDirectory = {
            aliasNames: Array.from(allAliases),
            groups: Array.from(grouped.values()).map((s) => Array.from(s)),
            canonicalByAliasKey,
        };
        masterDataLru.set(WAREHOUSE_ALIAS_CACHE_KEY, directory);
        return directory;
    } catch (err) {
        dbLogger.warn('[warehouse-alias] Gagal membaca inventory.warehouse_alias:', {
            error: err instanceof Error ? err.message : String(err),
        });
        return { aliasNames: [], groups: [], canonicalByAliasKey: {} };
    }
}

/**
 * Returns all canonical and alias master warehouse names stored in PostgreSQL.
 */
export async function getMasterWarehouseAliasNames(): Promise<string[]> {
    const dir = await getWarehouseAliasDirectory();
    return dir.aliasNames;
}

/**
 * Resolves a warehouse name/alias into its canonical `inventory.mas_wh.name` using DB metadata.
 * Falls back to trimmed input if the alias directory is empty or unmatched.
 */
export function canonicalizeWarehouseWithDirectory(
    name: string | null | undefined,
    dir: WarehouseAliasDirectory
): string {
    if (!name) return '';
    const trimmed = name.trim();
    if (!trimmed) return '';
    const key = normalizeWarehouseKey(trimmed);
    return dir.canonicalByAliasKey[key] ?? trimmed;
}

/**
 * Checks whether a warehouse name exists in the DB alias directory.
 */
export function isMasterWarehouseInDirectory(
    name: string | null | undefined,
    dir: WarehouseAliasDirectory
): boolean {
    if (!name) return false;
    const key = normalizeWarehouseKey(name);
    if (!key) return false;
    return Boolean(dir.canonicalByAliasKey[key]);
}

/**
 * Expands warehouse names using the database alias lookup (`inventory.warehouse_alias`).
 * Avoids any hardcoded TypeScript dictionary mapping (AGENTS.md §1.9).
 */
export async function expandWarehouseAliasesFromDb(
    warehouseNames: string | string[] | null | undefined
): Promise<string[]> {
    if (!warehouseNames) return [];
    const inputs = Array.isArray(warehouseNames) ? warehouseNames : [warehouseNames];
    const cleanInputs = inputs.map((v) => v?.trim() ?? '').filter((v) => v && v !== 'all');
    if (cleanInputs.length === 0) return [];

    const dir = await getWarehouseAliasDirectory();
    const result = new Set<string>();

    for (const trimmed of cleanInputs) {
        result.add(trimmed);
        const key = normalizeWarehouseKey(trimmed);
        for (const group of dir.groups) {
            if (group.some((alias) => normalizeWarehouseKey(alias) === key)) {
                for (const alias of group) {
                    result.add(alias);
                }
            }
        }
    }

    return Array.from(result);
}
