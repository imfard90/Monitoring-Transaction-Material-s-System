/**
 * Warehouse string normalization and matching helpers.
 * Database alias lookup lives in `inventory.warehouse_alias` (`warehouse-alias.server.ts`),
 * without hardcoded TypeScript warehouse dictionaries (AGENTS.md §1.9).
 */

/**
 * Normalizes a warehouse string for comparison:
 * lowercases and strips all whitespace.
 */
export function normalizeWarehouseKey(name: string | null | undefined): string {
    if (!name) return '';
    return name.trim().toLowerCase().replace(/\s+/g, '');
}

/**
 * Checks whether a given warehouse name matches any master warehouse in a DB-provided list.
 */
export function isMasterWarehouse(
    name: string | null | undefined,
    masterWarehouses?: Array<{ name: string | null }>
): boolean {
    if (!name || !masterWarehouses || masterWarehouses.length === 0) return false;
    return Boolean(findMatchingMasterWarehouse(name, masterWarehouses));
}

/**
 * Returns the canonical warehouse name by matching against an optional DB list of
 * master warehouses, or trims the input string when no lookup list is provided.
 */
export function toCanonicalWarehouseName(
    name: string | null | undefined,
    masterWarehouses?: Array<{ name: string | null }>
): string {
    if (!name) return '';
    const trimmed = name.trim();
    if (!trimmed) return '';
    if (masterWarehouses && masterWarehouses.length > 0) {
        const matched = findMatchingMasterWarehouse(trimmed, masterWarehouses);
        if (matched?.name) return matched.name.trim();
    }
    return trimmed;
}

/**
 * Checks whether two warehouse names refer to the same warehouse.
 * Handles whitespace variations (e.g. "SO Karang Pilang" vs "SO Karangpilang")
 * and case insensitivity.
 */
export function isSameWarehouse(
    nameA: string | null | undefined,
    nameB: string | null | undefined
): boolean {
    if (!nameA || !nameB) return false;
    return normalizeWarehouseKey(nameA) === normalizeWarehouseKey(nameB);
}

/**
 * Expands warehouse names against an explicit list of alias groups (typically fetched from DB),
 * or returns unique trimmed names if no alias groups are supplied.
 */
export function expandWarehouseAliases(
    warehouseNames: string | string[] | null | undefined,
    aliasGroups?: string[][]
): string[] {
    if (!warehouseNames) return [];
    const inputs = Array.isArray(warehouseNames) ? warehouseNames : [warehouseNames];
    const result = new Set<string>();

    for (const name of inputs) {
        if (!name || name === 'all') continue;
        const trimmed = name.trim();
        if (!trimmed) continue;
        result.add(trimmed);

        if (aliasGroups && aliasGroups.length > 0) {
            const key = normalizeWarehouseKey(trimmed);
            for (const group of aliasGroups) {
                if (group.some((alias) => normalizeWarehouseKey(alias) === key)) {
                    for (const alias of group) {
                        const cleanAlias = alias.trim();
                        if (cleanAlias) result.add(cleanAlias);
                    }
                }
            }
        }
    }

    return Array.from(result);
}

/**
 * Matches a warehouse name against a list of master warehouses (inventory.mas_wh items).
 */
export function findMatchingMasterWarehouse<T extends { name: string | null }>(
    warehouseName: string | null | undefined,
    masterWarehouses: T[]
): T | undefined {
    if (!warehouseName) return undefined;
    const targetKey = normalizeWarehouseKey(warehouseName);
    return masterWarehouses.find((wh) => normalizeWarehouseKey(wh.name) === targetKey);
}
