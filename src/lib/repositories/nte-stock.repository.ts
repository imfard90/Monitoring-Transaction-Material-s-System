import type { Kysely } from 'kysely';
import { type RawBuilder, sql } from 'kysely';
import type { DB } from '@/lib/db/database.types';
import '@/lib/db/database.types.nte';
import { db } from '@/lib/db/db';
import type {
    NteModelSummaryRow,
    NteSerialDetail,
    NteSerialRow,
    NteStatusOption,
    NteStockFilterParams,
    NteStockOverviewData,
    NteSyncCheckpointItem,
    NteTabStats,
    NteTimelineEntry,
    NteTopModelItem,
    NteWarehouseCategoryBreakdown,
    NteWarehouseMatrixRow,
    PaginatedResult,
} from '@/lib/nte-stock.types';
import {
    buildMatrixColumnTypes,
    deriveNteSoName,
    type NteScopeBucket,
    type NteStatusGroup,
    type NteTabKey,
    sanitizeNteLabel,
    sortNteItemTypes,
} from '@/lib/nte-stock-presentation';
import type { NteWarehouseAccess } from '@/lib/nte-stock-scope';

function toIso(value: Date | string | null | undefined): string | null {
    if (!value) return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

function emptyTabStats(): NteTabStats {
    return {
        totalInWarehouse: 0,
        readyStock: 0,
        availableReguler: 0,
        availableAsset: 0,
        inTransit: 0,
        allocatedProcess: 0,
        unavailable: 0,
    };
}

export function createEmptyOverview(tab: NteTabKey, scope: NteScopeBucket): NteStockOverviewData {
    return {
        tab,
        scope,
        tabStats: {
            tif: emptyTabStats(),
            telkom: emptyTabStats(),
        },
        scopeCounts: {
            warehouse: 0,
            technician: 0,
            installed: 0,
            all: 0,
            externalWarehouse: 0,
        },
        kpis: {
            totalScope: 0,
            ready: 0,
            availableReguler: 0,
            availableAsset: 0,
            inTransit: 0,
            allocatedProcess: 0,
            technician: 0,
            installed: 0,
            unavailable: 0,
        },
        categories: [],
        warehouseMatrix: [],
        topModels: [],
        statusOptions: [],
        typeOptions: [],
        merekOptions: [],
        ownerOptions: [],
        syncSummary: {
            totalEnabled: 0,
            okCount: 0,
            lastSyncedAt: null,
            checkpoints: [],
            syncControl: {
                canManage: false,
                isSuperUser: false,
                authStatus: null,
                lastSyncStatus: null,
                lastSyncMode: null,
                lastSyncedAt: null,
                lastAttemptAt: null,
                lastErrorCode: null,
                lastErrorMessage: null,
                tokenUpdatedAt: null,
                tokenUpdatedBy: null,
                tokenIat: null,
                tokenExp: null,
                tokenOwnerLabel: null,
                recentRuns: [],
            },
        },
    };
}

function buildEffectiveTabExpr(): RawBuilder<string> {
    return sql<string>`COALESCE(a_cur.owner::text, a_last.owner::text, CASE WHEN sn.owner = 'tif' THEN 'tif' ELSE 'telkom' END)`;
}

function buildScopeBucketExpr(): RawBuilder<string> {
    return sql<string>`CASE WHEN a_cur.sync_enabled = TRUE THEN 'warehouse' WHEN sn.location_type = 'TECHNICIAN' THEN 'technician' WHEN sn.location_type = 'CUSTOMER' THEN 'installed' ELSE 'external_wh' END`;
}

function buildAddressAccessCondition(
    access: Exclude<NteWarehouseAccess, { kind: 'none' }>,
    alias: 'a_cur' | 'addr'
): RawBuilder<unknown> {
    if (access.kind === 'all') return sql`TRUE`;
    const col = sql.raw(`${alias}.mapping_mas_wh`);
    const addrCol = sql.raw(`${alias}.address_name`);
    if (access.includeUnmappedDistrict) {
        return sql`(${col} = ANY(${access.warehouseIds}::int[]) OR ${addrCol} = 'tif_district_lamongan_wh')`;
    }
    return sql`${col} = ANY(${access.warehouseIds}::int[])`;
}

function buildSnAccessCondition(
    access: Exclude<NteWarehouseAccess, { kind: 'none' }>,
    scopeFilter: NteScopeBucket
): RawBuilder<unknown> {
    if (access.kind === 'all') return sql`TRUE`;

    if (scopeFilter === 'warehouse') {
        return buildAddressAccessCondition(access, 'a_cur');
    }

    if (access.isStaff) {
        return sql`COALESCE(a_cur.mapping_mas_wh, a_last.mapping_mas_wh) = ANY(${access.warehouseIds}::int[])`;
    }

    if (access.includeUnmappedDistrict) {
        return sql`(
            COALESCE(a_cur.mapping_mas_wh, a_last.mapping_mas_wh) = ANY(${access.warehouseIds}::int[])
            OR COALESCE(a_cur.address_name, a_last.address_name) = 'tif_district_lamongan_wh'
            OR (a_cur.address_name IS NULL AND a_last.address_name IS NULL)
        )`;
    }

    return sql`COALESCE(a_cur.mapping_mas_wh, a_last.mapping_mas_wh) = ANY(${access.warehouseIds}::int[])`;
}

function buildScopeBucketCondition(scopeFilter: NteScopeBucket): RawBuilder<unknown> {
    if (scopeFilter === 'warehouse') {
        return sql`a_cur.sync_enabled = TRUE`;
    }
    if (scopeFilter === 'technician') {
        return sql`(a_cur.sync_enabled IS NOT TRUE AND sn.location_type = 'TECHNICIAN')`;
    }
    if (scopeFilter === 'installed') {
        return sql`(a_cur.sync_enabled IS NOT TRUE AND sn.location_type = 'CUSTOMER')`;
    }
    return sql`TRUE`;
}

function buildFilterConditions(
    access: Exclude<NteWarehouseAccess, { kind: 'none' }>,
    filters: Omit<NteStockFilterParams, 'page' | 'pageSize'>
): RawBuilder<unknown>[] {
    const conditions: RawBuilder<unknown>[] = [
        sql`sn.is_in_scope = TRUE`,
        sql`${buildEffectiveTabExpr()} = ${filters.tab}`,
        buildScopeBucketCondition(filters.scope),
        buildSnAccessCondition(access, filters.scope),
    ];

    if (filters.warehouse && filters.warehouse !== 'all') {
        if (filters.warehouse === '__external__') {
            conditions.push(sql`(a_cur.address_name IS NULL AND a_last.address_name IS NULL)`);
        } else if (filters.scope === 'warehouse') {
            conditions.push(sql`a_cur.address_name = ${filters.warehouse}`);
        } else {
            conditions.push(
                sql`COALESCE(a_cur.address_name, a_last.address_name) = ${filters.warehouse}`
            );
        }
    }

    if (filters.statusGroup && filters.statusGroup !== 'all') {
        if (filters.statusGroup === 'ready') {
            conditions.push(sql`st.is_stock_available = TRUE`);
        } else {
            conditions.push(sql`st.status_group = ${filters.statusGroup}`);
        }
    }

    if (filters.statusCode && filters.statusCode !== 'all') {
        conditions.push(sql`sn.inventory_status = ${filters.statusCode}`);
    }

    if (filters.itemType && filters.itemType !== 'all') {
        conditions.push(sql`item.type = ${filters.itemType}`);
    }

    if (filters.merek && filters.merek !== 'all') {
        conditions.push(sql`item.merek = ${filters.merek}`);
    }

    if (filters.owner && filters.owner !== 'all') {
        conditions.push(sql`sn.owner = ${filters.owner}`);
    }

    const q = filters.search?.trim();
    if (q) {
        const pattern = `%${q}%`;
        conditions.push(
            sql`(
                sn.serial_number ILIKE ${pattern}
                OR sn.mac_address ILIKE ${pattern}
                OR sn.item_description ILIKE ${pattern}
                OR item.merek ILIKE ${pattern}
                OR item.type_sn ILIKE ${pattern}
                OR sn.holder_name ILIKE ${pattern}
                OR sn.holder_code ILIKE ${pattern}
                OR sn.wo_number ILIKE ${pattern}
                OR sn.inet_number ILIKE ${pattern}
                OR sn.asset_number ILIKE ${pattern}
            )`
        );
    }

    return conditions;
}

export const createNteStockRepository = (_db: Kysely<DB>) => ({
    async getOverview(params: {
        tab: NteTabKey;
        scope: NteScopeBucket;
        access: NteWarehouseAccess;
    }): Promise<NteStockOverviewData> {
        const { tab, scope, access } = params;
        if (access.kind === 'none') {
            return createEmptyOverview(tab, scope);
        }

        const addrAccessSql = buildAddressAccessCondition(access, 'addr');
        const addrCurAccessSql = buildAddressAccessCondition(access, 'a_cur');
        const snAccessSql = buildSnAccessCondition(access, scope);
        const tabExpr = buildEffectiveTabExpr();
        const bucketExpr = buildScopeBucketExpr();
        const scopeBucketSql = buildScopeBucketCondition(scope);
        // For scopeCounts we need full visibility across all buckets in the active tab
        const snAllBucketAccessSql = buildSnAccessCondition(access, 'all');

        const [whResult, statusResult, matrixResult, modelOptionsResult, ownerResult] =
            await Promise.all([
                // 1. Active enabled warehouses + in-warehouse counts for both tabs + sync checkpoints
                sql<{
                    address_name: string;
                    ui_label: string;
                    owner: string;
                    scmt_location_id: string | null;
                    scmt_location_code: string | null;
                    last_synced_at: Date | null;
                    last_attempt_at: Date | null;
                    sync_status: string | null;
                    inserted_sn: number;
                    updated_sn: number;
                    new_log_headers: number;
                    new_log_items: number;
                    sync_error_message: string | null;
                    total_wh: string;
                    ready_stock: string;
                    avail_reguler: string;
                    avail_asset: string;
                    in_transit: string;
                    allocated_proc: string;
                    unavailable: string;
                }>`
                    SELECT addr.address_name,
                           addr.ui_label,
                           addr.owner::text AS owner,
                           COALESCE(cp.scmt_location_id, addr.scmt_location_id)::text AS scmt_location_id,
                           addr.scmt_location_code,
                           COALESCE(cp.last_synced_at, addr.last_synced_at) AS last_synced_at,
                           COALESCE(cp.last_attempt_at, cp.last_synced_at, addr.last_synced_at) AS last_attempt_at,
                           cp.status AS sync_status,
                           COALESCE(cp.inserted_sn, 0)::int AS inserted_sn,
                           COALESCE(cp.updated_sn, 0)::int AS updated_sn,
                           COALESCE(cp.new_log_headers, 0)::int AS new_log_headers,
                           COALESCE(cp.new_log_items, 0)::int AS new_log_items,
                           cp.error_message AS sync_error_message,
                           COUNT(sn.id)::text AS total_wh,
                           COUNT(sn.id) FILTER (WHERE st.is_stock_available = TRUE)::text AS ready_stock,
                           COUNT(sn.id) FILTER (WHERE sn.inventory_status = 'AVAILABLE')::text AS avail_reguler,
                           COUNT(sn.id) FILTER (WHERE sn.inventory_status = 'AVAILABLE ASSET')::text AS avail_asset,
                           COUNT(sn.id) FILTER (WHERE st.status_group = 'in_transit')::text AS in_transit,
                           COUNT(sn.id) FILTER (WHERE st.status_group = 'allocated')::text AS allocated_proc,
                           COUNT(sn.id) FILTER (WHERE st.status_group = 'unavailable')::text AS unavailable
                    FROM nte_inventory.mas_address_nte addr
                    LEFT JOIN nte_inventory.sync_checkpoints cp ON cp.address_name = addr.address_name
                    LEFT JOIN nte_inventory.mas_sn_nte sn ON sn.address = addr.address_name AND sn.is_in_scope = TRUE
                    LEFT JOIN nte_inventory.mas_status_nte st ON st.status_code = sn.inventory_status
                    WHERE addr.sync_enabled = TRUE
                      AND ${addrAccessSql}
                    GROUP BY addr.address_name,
                             addr.ui_label,
                             addr.owner,
                             COALESCE(cp.scmt_location_id, addr.scmt_location_id),
                             addr.scmt_location_code,
                             COALESCE(cp.last_synced_at, addr.last_synced_at),
                             COALESCE(cp.last_attempt_at, cp.last_synced_at, addr.last_synced_at),
                             cp.status,
                             COALESCE(cp.inserted_sn, 0),
                             COALESCE(cp.updated_sn, 0),
                             COALESCE(cp.new_log_headers, 0),
                             COALESCE(cp.new_log_items, 0),
                             cp.error_message
                    ORDER BY addr.owner,
                             CASE WHEN addr.address_name LIKE '%district%' THEN 1 ELSE 0 END,
                             REPLACE(addr.ui_label, 'Karangpilang', 'Bambe')
                `.execute(_db),

                // 2. Scope bucket counts & status breakdown for the active tab
                sql<{
                    scope_bucket: string;
                    status_code: string;
                    display_label: string;
                    status_group: NteStatusGroup;
                    is_stock_available: boolean;
                    sort_order: number;
                    cnt: string;
                }>`
                    SELECT ${bucketExpr} AS scope_bucket,
                           st.status_code,
                           st.display_label,
                           st.status_group,
                           st.is_stock_available,
                           st.sort_order,
                           COUNT(*)::text AS cnt
                    FROM nte_inventory.mas_sn_nte sn
                    JOIN nte_inventory.mas_status_nte st ON st.status_code = sn.inventory_status
                    LEFT JOIN nte_inventory.mas_address_nte a_cur ON a_cur.address_name = sn.address
                    LEFT JOIN nte_inventory.mas_address_nte a_last ON a_last.address_name = sn.last_warehouse_address
                    WHERE ${tabExpr} = ${tab}
                      AND sn.is_in_scope = TRUE
                      AND ${snAllBucketAccessSql}
                    GROUP BY 1, st.status_code, st.display_label, st.status_group, st.is_stock_available, st.sort_order
                    ORDER BY st.sort_order
                `.execute(_db),

                // 3. Warehouse x Item Type Matrix (always pure AVAILABLE & AVAILABLE ASSET in active WH for the tab)
                sql<{
                    wh_key: string;
                    item_type: string;
                    avail_reguler: string;
                    avail_asset: string;
                }>`
                    SELECT a_cur.address_name AS wh_key,
                           item.type AS item_type,
                           COUNT(*) FILTER (WHERE sn.inventory_status = 'AVAILABLE')::text AS avail_reguler,
                           COUNT(*) FILTER (WHERE sn.inventory_status = 'AVAILABLE ASSET')::text AS avail_asset
                    FROM nte_inventory.mas_sn_nte sn
                    JOIN nte_inventory.mas_address_nte a_cur ON a_cur.address_name = sn.address
                    JOIN nte_inventory.mas_item_nte item ON item.id = sn.item_id
                    WHERE a_cur.sync_enabled = TRUE
                      AND a_cur.owner::text = ${tab}
                      AND sn.is_in_scope = TRUE
                      AND sn.inventory_status IN ('AVAILABLE', 'AVAILABLE ASSET')
                      AND ${addrCurAccessSql}
                    GROUP BY a_cur.address_name, item.type
                    ORDER BY a_cur.address_name, item.type
                `.execute(_db),

                // 4. Models + filter dropdowns for active tab + selected scope
                sql<{
                    item_type: string;
                    merek: string;
                    type_sn: string;
                    ready: string;
                    non_ready: string;
                    total: string;
                }>`
                    SELECT item.type AS item_type,
                           item.merek,
                           item.type_sn,
                           COUNT(*) FILTER (WHERE st.is_stock_available = TRUE)::text AS ready,
                           COUNT(*) FILTER (WHERE st.is_stock_available = FALSE)::text AS non_ready,
                           COUNT(*)::text AS total
                    FROM nte_inventory.mas_sn_nte sn
                    JOIN nte_inventory.mas_item_nte item ON item.id = sn.item_id
                    JOIN nte_inventory.mas_status_nte st ON st.status_code = sn.inventory_status
                    LEFT JOIN nte_inventory.mas_address_nte a_cur ON a_cur.address_name = sn.address
                    LEFT JOIN nte_inventory.mas_address_nte a_last ON a_last.address_name = sn.last_warehouse_address
                    WHERE ${tabExpr} = ${tab}
                      AND sn.is_in_scope = TRUE
                      AND ${scopeBucketSql}
                      AND ${snAccessSql}
                    GROUP BY item.type, item.merek, item.type_sn
                    ORDER BY COUNT(*) DESC, item.type, item.merek, item.type_sn
                `.execute(_db),

                // 5. Active owners lookup
                sql<{ owner_code: string; display_label: string }>`
                    SELECT owner_code, display_label
                    FROM nte_inventory.mas_owner_nte
                    WHERE is_active = TRUE
                    ORDER BY CASE owner_code WHEN 'tif' THEN 1 WHEN 'telkom' THEN 2 ELSE 3 END, display_label
                `.execute(_db),
            ]);

        // Aggregate Tab Stats & Checkpoints
        const tabStats: Record<NteTabKey, NteTabStats> = {
            tif: emptyTabStats(),
            telkom: emptyTabStats(),
        };

        const activeWhMap = new Map<string, NteWarehouseMatrixRow>();
        const checkpoints: NteSyncCheckpointItem[] = [];
        let latestSyncIso: string | null = null;
        let okCount = 0;

        for (const row of whResult.rows) {
            const ownerKey: NteTabKey = row.owner === 'tif' ? 'tif' : 'telkom';
            const uiLabel = sanitizeNteLabel(row.ui_label);
            const soName = deriveNteSoName(uiLabel);
            const syncedAt = toIso(row.last_synced_at);

            if (syncedAt && (!latestSyncIso || syncedAt > latestSyncIso)) {
                latestSyncIso = syncedAt;
            }
            if ((row.sync_status ?? '').toUpperCase() === 'SUCCESS') {
                okCount += 1;
            }

            const totalInWh = Number(row.total_wh);
            const readyStock = Number(row.ready_stock);
            const availReg = Number(row.avail_reguler);
            const availAsset = Number(row.avail_asset);
            const inTransit = Number(row.in_transit);
            const allocatedProc = Number(row.allocated_proc);
            const unavailable = Number(row.unavailable);

            const targetStats = tabStats[ownerKey];
            targetStats.totalInWarehouse += totalInWh;
            targetStats.readyStock += readyStock;
            targetStats.availableReguler += availReg;
            targetStats.availableAsset += availAsset;
            targetStats.inTransit += inTransit;
            targetStats.allocatedProcess += allocatedProc;
            targetStats.unavailable += unavailable;

            checkpoints.push({
                addressName: row.address_name,
                uiLabel,
                soName,
                owner: ownerKey,
                scmtLocationId: row.scmt_location_id,
                totalSn: totalInWh,
                insertedSn: Number(row.inserted_sn ?? 0),
                updatedSn: Number(row.updated_sn ?? 0),
                newLogHeaders: Number(row.new_log_headers ?? 0),
                newLogItems: Number(row.new_log_items ?? 0),
                status: row.sync_status ?? 'UNKNOWN',
                errorMessage: row.sync_error_message,
                lastSyncedAt: syncedAt,
                lastAttemptAt: toIso(row.last_attempt_at),
            });

            if (ownerKey === tab) {
                activeWhMap.set(row.address_name, {
                    addressName: row.address_name,
                    uiLabel,
                    soName,
                    owner: ownerKey,
                    scmtLocationCode: row.scmt_location_code,
                    lastSyncedAt: syncedAt,
                    syncStatus: row.sync_status,
                    ready: readyStock,
                    availableReguler: availReg,
                    availableAsset: availAsset,
                    inTransit,
                    allocatedProcess: allocatedProc,
                    technician: 0,
                    installed: 0,
                    unavailable,
                    total: totalInWh,
                    availableCategories: {},
                    assetCategories: {},
                    categories: {},
                });
            }
        }

        // Aggregate Scope Counts + Status Options + KPI Summary
        const scopeCounts = {
            warehouse: 0,
            technician: 0,
            installed: 0,
            all: 0,
            externalWarehouse: 0,
        };
        const statusOptionMap = new Map<string, NteStatusOption & { sortOrder: number }>();

        const kpis = {
            totalScope: 0,
            ready: 0,
            availableReguler: 0,
            availableAsset: 0,
            inTransit: 0,
            allocatedProcess: 0,
            technician: 0,
            installed: 0,
            unavailable: 0,
        };

        for (const r of statusResult.rows) {
            const count = Number(r.cnt);
            if (r.scope_bucket === 'warehouse') scopeCounts.warehouse += count;
            else if (r.scope_bucket === 'technician') scopeCounts.technician += count;
            else if (r.scope_bucket === 'installed') scopeCounts.installed += count;
            else scopeCounts.externalWarehouse += count;
            scopeCounts.all += count;

            const inSelectedScope = scope === 'all' || r.scope_bucket === scope;
            if (!inSelectedScope) continue;

            kpis.totalScope += count;
            if (r.is_stock_available) kpis.ready += count;
            if (r.status_code === 'AVAILABLE') kpis.availableReguler += count;
            if (r.status_code === 'AVAILABLE ASSET') kpis.availableAsset += count;
            if (r.status_group === 'in_transit') kpis.inTransit += count;
            if (r.status_group === 'allocated') kpis.allocatedProcess += count;
            if (r.status_group === 'technician') kpis.technician += count;
            if (r.status_group === 'installed') kpis.installed += count;
            if (r.status_group === 'unavailable') kpis.unavailable += count;

            const existingOpt = statusOptionMap.get(r.status_code);
            if (existingOpt) {
                existingOpt.count += count;
            } else {
                statusOptionMap.set(r.status_code, {
                    statusCode: r.status_code,
                    displayLabel: r.display_label,
                    statusGroup: r.status_group,
                    isStockAvailable: r.is_stock_available,
                    sortOrder: r.sort_order,
                    count,
                });
            }
        }

        const statusOptions: NteStatusOption[] = Array.from(statusOptionMap.values())
            .sort((a, b) => a.sortOrder - b.sortOrder)
            .map(({ sortOrder: _sortOrder, ...rest }) => rest);

        // Merge Matrix Rows (AVAILABLE & AVAILABLE ASSET per warehouse x device type)
        const categorySet = new Set<string>();
        for (const r of matrixResult.rows) {
            const whRow = activeWhMap.get(r.wh_key);
            if (!whRow) continue;

            const availQty = Number(r.avail_reguler);
            const assetQty = Number(r.avail_asset);
            const ready = availQty + assetQty;

            if (ready > 0) {
                categorySet.add(r.item_type);
            }
            if (availQty > 0) {
                whRow.availableCategories[r.item_type] =
                    (whRow.availableCategories[r.item_type] ?? 0) + availQty;
            }
            if (assetQty > 0) {
                whRow.assetCategories[r.item_type] =
                    (whRow.assetCategories[r.item_type] ?? 0) + assetQty;
            }

            const existingCat: NteWarehouseCategoryBreakdown = whRow.categories[r.item_type] ?? {
                type: r.item_type,
                ready: 0,
                nonReady: 0,
                total: 0,
            };
            existingCat.ready += ready;
            existingCat.total += ready;
            whRow.categories[r.item_type] = existingCat;
        }

        const categories = buildMatrixColumnTypes(categorySet);

        const topModels: NteTopModelItem[] = [];
        const typeSet = new Set<string>();
        const merekSet = new Set<string>();

        for (const r of modelOptionsResult.rows) {
            typeSet.add(r.item_type);
            merekSet.add(r.merek);
            if (topModels.length < 8) {
                topModels.push({
                    type: r.item_type,
                    merek: r.merek,
                    typeSn: r.type_sn,
                    ready: Number(r.ready),
                    nonReady: Number(r.non_ready),
                    total: Number(r.total),
                });
            }
        }

        const typeOptions = sortNteItemTypes(typeSet);

        return {
            tab,
            scope,
            tabStats,
            scopeCounts,
            kpis,
            categories,
            warehouseMatrix: Array.from(activeWhMap.values()),
            topModels,
            statusOptions,
            typeOptions,
            merekOptions: Array.from(merekSet).sort((a, b) => a.localeCompare(b)),
            ownerOptions: ownerResult.rows.map((o) => ({
                code: o.owner_code,
                label: o.display_label,
            })),
            syncSummary: {
                totalEnabled: checkpoints.length,
                okCount,
                lastSyncedAt: latestSyncIso,
                checkpoints,
                syncControl: {
                    canManage: false,
                    isSuperUser: false,
                    authStatus: null,
                    lastSyncStatus: null,
                    lastSyncMode: null,
                    lastSyncedAt: latestSyncIso,
                    lastAttemptAt: null,
                    lastErrorCode: null,
                    lastErrorMessage: null,
                    tokenUpdatedAt: null,
                    tokenUpdatedBy: null,
                    tokenIat: null,
                    tokenExp: null,
                    tokenOwnerLabel: null,
                    recentRuns: [],
                },
            },
        };
    },

    async listModels(
        filters: NteStockFilterParams,
        access: NteWarehouseAccess
    ): Promise<PaginatedResult<NteModelSummaryRow>> {
        if (access.kind === 'none') {
            return {
                rows: [],
                total: 0,
                page: filters.page,
                pageSize: filters.pageSize,
                totalPages: 1,
            };
        }

        const conditions = buildFilterConditions(access, filters);
        const offset = (filters.page - 1) * filters.pageSize;

        const result = await sql<{
            address_name: string;
            warehouse_label: string;
            item_type: string;
            merek: string;
            type_sn: string;
            item_description: string;
            sn_owner: string;
            avail_reguler: string;
            avail_asset: string;
            ready: string;
            in_transit: string;
            allocated_proc: string;
            technician: string;
            installed: string;
            unavailable: string;
            total: string;
            total_count: string;
        }>`
            WITH grouped AS (
                SELECT COALESCE(a_cur.address_name, a_last.address_name, '__external__') AS address_name,
                       COALESCE(
                           NULLIF(REPLACE(a_cur.ui_label, 'Karangpilang', 'Bambe'), ''),
                           NULLIF(REPLACE(a_last.ui_label, 'Karangpilang', 'Bambe'), ''),
                           COALESCE(sn.location_description, 'Gudang Luar Region')
                       ) AS warehouse_label,
                       item.type AS item_type,
                       item.merek,
                       item.type_sn,
                       item.item_description,
                       sn.owner::text AS sn_owner,
                       COUNT(*) FILTER (WHERE sn.inventory_status = 'AVAILABLE')::text AS avail_reguler,
                       COUNT(*) FILTER (WHERE sn.inventory_status = 'AVAILABLE ASSET')::text AS avail_asset,
                       COUNT(*) FILTER (WHERE st.is_stock_available = TRUE)::text AS ready,
                       COUNT(*) FILTER (WHERE st.status_group = 'in_transit')::text AS in_transit,
                       COUNT(*) FILTER (WHERE st.status_group = 'allocated')::text AS allocated_proc,
                       COUNT(*) FILTER (WHERE st.status_group = 'technician')::text AS technician,
                       COUNT(*) FILTER (WHERE st.status_group = 'installed')::text AS installed,
                       COUNT(*) FILTER (WHERE st.status_group = 'unavailable')::text AS unavailable,
                       COUNT(*)::text AS total
                FROM nte_inventory.mas_sn_nte sn
                JOIN nte_inventory.mas_item_nte item ON item.id = sn.item_id
                JOIN nte_inventory.mas_status_nte st ON st.status_code = sn.inventory_status
                LEFT JOIN nte_inventory.mas_address_nte a_cur ON a_cur.address_name = sn.address
                LEFT JOIN nte_inventory.mas_address_nte a_last ON a_last.address_name = sn.last_warehouse_address
                WHERE ${sql.join(conditions, sql` AND `)}
                GROUP BY 1, 2, item.type, item.merek, item.type_sn, item.item_description, sn.owner
            )
            SELECT *, COUNT(*) OVER()::text AS total_count
            FROM grouped
            ORDER BY warehouse_label, item_type, merek, type_sn, sn_owner
            LIMIT ${filters.pageSize} OFFSET ${offset}
        `.execute(_db);

        const total = Number(result.rows[0]?.total_count ?? 0);
        const totalPages = Math.max(1, Math.ceil(total / filters.pageSize));

        return {
            rows: result.rows.map((r) => {
                const warehouseLabel = sanitizeNteLabel(r.warehouse_label);
                return {
                    addressName: r.address_name,
                    warehouseLabel,
                    soName: deriveNteSoName(warehouseLabel),
                    itemType: r.item_type,
                    merek: r.merek,
                    typeSn: r.type_sn,
                    itemDescription: r.item_description,
                    snOwner: r.sn_owner,
                    availableReguler: Number(r.avail_reguler),
                    availableAsset: Number(r.avail_asset),
                    ready: Number(r.ready),
                    inTransit: Number(r.in_transit),
                    allocatedProcess: Number(r.allocated_proc),
                    technician: Number(r.technician),
                    installed: Number(r.installed),
                    unavailable: Number(r.unavailable),
                    total: Number(r.total),
                };
            }),
            total,
            page: filters.page,
            pageSize: filters.pageSize,
            totalPages,
        };
    },

    async listSerials(
        filters: NteStockFilterParams,
        access: NteWarehouseAccess
    ): Promise<PaginatedResult<NteSerialRow>> {
        if (access.kind === 'none') {
            return {
                rows: [],
                total: 0,
                page: filters.page,
                pageSize: filters.pageSize,
                totalPages: 1,
            };
        }

        const conditions = buildFilterConditions(access, filters);
        const offset = (filters.page - 1) * filters.pageSize;

        const result = await sql<{
            id: string;
            serial_number: string;
            mac_address: string | null;
            item_description: string;
            item_type: string;
            merek: string;
            type_sn: string;
            sn_owner: string;
            inventory_status: string;
            condition_status: string;
            address: string | null;
            warehouse_label: string;
            last_warehouse_address: string | null;
            last_warehouse_label: string;
            location_type: string;
            location_description: string | null;
            holder_type: string | null;
            holder_code: string | null;
            holder_name: string | null;
            status_sap: string | null;
            asset_number: string | null;
            warranty_expired_at: Date | null;
            wo_number: string | null;
            inet_number: string | null;
            last_trx_id: string | null;
            last_trx_type: string | null;
            last_trx_at: Date | null;
            last_synced_at: Date | null;
            total_count: string;
        }>`
            SELECT sn.id::text AS id,
                   sn.serial_number,
                   sn.mac_address,
                   sn.item_description,
                   item.type AS item_type,
                   item.merek,
                   item.type_sn,
                   sn.owner::text AS sn_owner,
                   sn.inventory_status,
                   sn.condition_status,
                   sn.address,
                   COALESCE(
                       NULLIF(REPLACE(a_cur.ui_label, 'Karangpilang', 'Bambe'), ''),
                       NULLIF(sn.location_description, ''),
                       '—'
                   ) AS warehouse_label,
                   sn.last_warehouse_address,
                   COALESCE(
                       NULLIF(REPLACE(a_last.ui_label, 'Karangpilang', 'Bambe'), ''),
                       '—'
                   ) AS last_warehouse_label,
                   sn.location_type,
                   sn.location_description,
                   sn.holder_type,
                   sn.holder_code,
                   sn.holder_name,
                   sn.status_sap,
                   sn.asset_number,
                   sn.warranty_expired_at,
                   sn.wo_number,
                   sn.inet_number,
                   sn.last_trx_id,
                   sn.last_trx_type,
                   sn.last_trx_at,
                   sn.last_synced_at,
                   COUNT(*) OVER()::text AS total_count
            FROM nte_inventory.mas_sn_nte sn
            JOIN nte_inventory.mas_item_nte item ON item.id = sn.item_id
            JOIN nte_inventory.mas_status_nte st ON st.status_code = sn.inventory_status
            LEFT JOIN nte_inventory.mas_address_nte a_cur ON a_cur.address_name = sn.address
            LEFT JOIN nte_inventory.mas_address_nte a_last ON a_last.address_name = sn.last_warehouse_address
            WHERE ${sql.join(conditions, sql` AND `)}
            ORDER BY st.sort_order ASC, sn.last_trx_at DESC NULLS LAST, sn.serial_number ASC
            LIMIT ${filters.pageSize} OFFSET ${offset}
        `.execute(_db);

        const total = Number(result.rows[0]?.total_count ?? 0);
        const totalPages = Math.max(1, Math.ceil(total / filters.pageSize));

        return {
            rows: result.rows.map((r) => ({
                id: r.id,
                serialNumber: r.serial_number,
                macAddress: r.mac_address,
                itemDescription: r.item_description,
                itemType: r.item_type,
                merek: r.merek,
                typeSn: r.type_sn,
                snOwner: r.sn_owner,
                inventoryStatus: r.inventory_status,
                conditionStatus: r.condition_status,
                address: r.address,
                warehouseLabel: sanitizeNteLabel(r.warehouse_label),
                lastWarehouseAddress: r.last_warehouse_address,
                lastWarehouseLabel: sanitizeNteLabel(r.last_warehouse_label),
                locationType: r.location_type,
                locationDescription: r.location_description
                    ? sanitizeNteLabel(r.location_description)
                    : null,
                holderType: r.holder_type,
                holderCode: r.holder_code,
                holderName: r.holder_name,
                statusSap: r.status_sap,
                assetNumber: r.asset_number,
                warrantyExpiredAt: toIso(r.warranty_expired_at),
                woNumber: r.wo_number,
                inetNumber: r.inet_number,
                lastTrxId: r.last_trx_id,
                lastTrxType: r.last_trx_type,
                lastTrxAt: toIso(r.last_trx_at),
                lastSyncedAt: toIso(r.last_synced_at),
            })),
            total,
            page: filters.page,
            pageSize: filters.pageSize,
            totalPages,
        };
    },

    async getSerialDetail(
        serialNumber: string,
        access: NteWarehouseAccess
    ): Promise<NteSerialDetail | null> {
        if (access.kind === 'none') return null;

        const snAccessSql = buildSnAccessCondition(access, 'all');

        const profileRes = await sql<{
            id: string;
            serial_number: string;
            mac_address: string | null;
            item_description: string;
            item_type: string;
            merek: string;
            type_sn: string;
            sn_owner: string;
            inventory_status: string;
            condition_status: string;
            address: string | null;
            warehouse_label: string;
            last_warehouse_address: string | null;
            last_warehouse_label: string;
            location_type: string;
            location_code: string | null;
            location_description: string | null;
            holder_type: string | null;
            holder_code: string | null;
            holder_name: string | null;
            scmt_item_id: string | null;
            status_sap: string | null;
            asset_number: string | null;
            sap_id: string | null;
            purchase_reference: string | null;
            supplier: string | null;
            received_at: Date | null;
            warranty_start_at: Date | null;
            warranty_expired_at: Date | null;
            wo_number: string | null;
            inet_number: string | null;
            last_trx_id: string | null;
            last_trx_type: string | null;
            last_trx_status: string | null;
            last_trx_at: Date | null;
            source_system: string;
            first_seen_at: Date | null;
            last_synced_at: Date | null;
        }>`
            SELECT sn.id::text AS id,
                   sn.serial_number,
                   sn.mac_address,
                   sn.item_description,
                   item.type AS item_type,
                   item.merek,
                   item.type_sn,
                   sn.owner::text AS sn_owner,
                   sn.inventory_status,
                   sn.condition_status,
                   sn.address,
                   COALESCE(
                       NULLIF(REPLACE(a_cur.ui_label, 'Karangpilang', 'Bambe'), ''),
                       NULLIF(sn.location_description, ''),
                       '—'
                   ) AS warehouse_label,
                   sn.last_warehouse_address,
                   COALESCE(
                       NULLIF(REPLACE(a_last.ui_label, 'Karangpilang', 'Bambe'), ''),
                       '—'
                   ) AS last_warehouse_label,
                   sn.location_type,
                   sn.location_code,
                   sn.location_description,
                   sn.holder_type,
                   sn.holder_code,
                   sn.holder_name,
                   sn.scmt_item_id::text AS scmt_item_id,
                   sn.status_sap,
                   sn.asset_number,
                   sn.sap_id::text AS sap_id,
                   sn.purchase_reference,
                   sn.supplier,
                   sn.received_at,
                   sn.warranty_start_at,
                   sn.warranty_expired_at,
                   sn.wo_number,
                   sn.inet_number,
                   sn.last_trx_id,
                   sn.last_trx_type,
                   sn.last_trx_status,
                   sn.last_trx_at,
                   sn.source_system,
                   sn.first_seen_at,
                   sn.last_synced_at
            FROM nte_inventory.mas_sn_nte sn
            JOIN nte_inventory.mas_item_nte item ON item.id = sn.item_id
            LEFT JOIN nte_inventory.mas_address_nte a_cur ON a_cur.address_name = sn.address
            LEFT JOIN nte_inventory.mas_address_nte a_last ON a_last.address_name = sn.last_warehouse_address
            WHERE sn.serial_number = ${serialNumber}
              AND sn.is_in_scope = TRUE
              AND ${snAccessSql}
            LIMIT 1
        `.execute(_db);

        const row = profileRes.rows[0];
        if (!row) return null;

        // Indexed lookup via log_transaction_items(sn_id, trx_created_at DESC)
        const historyRes = await sql<{
            id: string;
            id_transaksi: string;
            type_transaksi: string;
            status: string;
            source_system: string;
            asal: string | null;
            asal_label: string | null;
            asal_code: string | null;
            tujuan: string | null;
            tujuan_label: string | null;
            tujuan_code: string | null;
            condition_status: string | null;
            asset_status: string | null;
            created_by: string;
            created_by_name: string | null;
            approved_by: string | null;
            approved_at: Date | null;
            trx_at: Date;
            notes: string | null;
        }>`
            SELECT i.id::text AS id,
                   h.id_transaksi,
                   h.type_transaksi,
                   h.status,
                   h.source_system,
                   h.asal,
                   COALESCE(
                       NULLIF(REPLACE(a_from.ui_label, 'Karangpilang', 'Bambe'), ''),
                       NULLIF(h.asal_name, '')
                   ) AS asal_label,
                   h.asal_code,
                   h.tujuan,
                   COALESCE(
                       NULLIF(REPLACE(a_to.ui_label, 'Karangpilang', 'Bambe'), ''),
                       NULLIF(h.tujuan_name, '')
                   ) AS tujuan_label,
                   h.tujuan_code,
                   i.condition_status,
                   i.asset_status,
                   h.created_by,
                   emp.nama AS created_by_name,
                   h.approved_by,
                   h.approved_at,
                   COALESCE(h.raw_created_at, i.trx_created_at, h.created_at) AS trx_at,
                   h.notes
            FROM nte_inventory.log_transaction_items i
            JOIN nte_inventory.log_transaction_header h ON h.id_transaksi = i.id_transaksi
            LEFT JOIN nte_inventory.mas_address_nte a_from ON a_from.address_name = h.asal
            LEFT JOIN nte_inventory.mas_address_nte a_to ON a_to.address_name = h.tujuan
            LEFT JOIN hr.employees emp ON emp.nik = h.created_by
            WHERE i.sn_id = ${row.id}::bigint
            ORDER BY COALESCE(h.raw_created_at, i.trx_created_at, h.created_at) DESC,
                     i.scmt_log_index DESC NULLS LAST,
                     i.id DESC
            LIMIT 100
        `.execute(_db);

        const timeline: NteTimelineEntry[] = historyRes.rows.map((h) => ({
            id: h.id,
            idTransaksi: h.id_transaksi,
            typeTransaksi: h.type_transaksi,
            status: h.status,
            sourceSystem: h.source_system,
            asal: h.asal,
            asalLabel: h.asal_label ? sanitizeNteLabel(h.asal_label) : null,
            asalCode: h.asal_code,
            tujuan: h.tujuan,
            tujuanLabel: h.tujuan_label ? sanitizeNteLabel(h.tujuan_label) : null,
            tujuanCode: h.tujuan_code,
            conditionStatus: h.condition_status,
            assetStatus: h.asset_status,
            createdBy: h.created_by,
            createdByName: h.created_by_name,
            approvedBy: h.approved_by,
            approvedAt: toIso(h.approved_at),
            trxAt: toIso(h.trx_at) ?? new Date().toISOString(),
            notes: h.notes,
        }));

        return {
            id: row.id,
            serialNumber: row.serial_number,
            macAddress: row.mac_address,
            itemDescription: row.item_description,
            itemType: row.item_type,
            merek: row.merek,
            typeSn: row.type_sn,
            snOwner: row.sn_owner,
            inventoryStatus: row.inventory_status,
            conditionStatus: row.condition_status,
            address: row.address,
            warehouseLabel: sanitizeNteLabel(row.warehouse_label),
            lastWarehouseAddress: row.last_warehouse_address,
            lastWarehouseLabel: sanitizeNteLabel(row.last_warehouse_label),
            locationType: row.location_type,
            locationCode: row.location_code,
            locationDescription: row.location_description
                ? sanitizeNteLabel(row.location_description)
                : null,
            holderType: row.holder_type,
            holderCode: row.holder_code,
            holderName: row.holder_name,
            scmtItemId: row.scmt_item_id,
            statusSap: row.status_sap,
            assetNumber: row.asset_number,
            sapId: row.sap_id,
            purchaseReference: row.purchase_reference,
            supplier: row.supplier,
            receivedAt: toIso(row.received_at),
            warrantyStartAt: toIso(row.warranty_start_at),
            warrantyExpiredAt: toIso(row.warranty_expired_at),
            woNumber: row.wo_number,
            inetNumber: row.inet_number,
            lastTrxId: row.last_trx_id,
            lastTrxType: row.last_trx_type,
            lastTrxStatus: row.last_trx_status,
            lastTrxAt: toIso(row.last_trx_at),
            sourceSystem: row.source_system,
            firstSeenAt: toIso(row.first_seen_at),
            lastSyncedAt: toIso(row.last_synced_at),
            timeline,
        };
    },
});

export const nteStockRepository = createNteStockRepository(db);
