/**
 * Hasil Rekon (reconciliation result) read operations.
 *
 * Covers the new `rekon_used_header` flow, the legacy `hasil_rekon` flow,
 * paginated listing, filter options, and export.
 */

import type { Kysely, Transaction } from 'kysely';
import { sql } from 'kysely';
import { getOrSetLru, masterDataLru } from '@/lib/cache/lru-cache';
import { getWibDayBounds } from '@/lib/date-wib';
import type { DB } from '@/lib/db/database.types';
import { parsePaginationParams } from '@/lib/utils/pagination';
import { getWarehouseAliasDirectory } from '@/lib/warehouse-alias.server';
import { expandWarehouseAliases } from '@/lib/warehouse-helper';
import type { HasilRekonItem, HasilRekonPaginatedFilter } from './types';

export const createHasilRekonRepository = (dbClient: Kysely<DB> | Transaction<DB>) => ({
    /**
     * Get New Hasil Rekon (rekon_used_header) with date range and optional warehouse scoping
     */
    getNewHasilRekon: async (params: {
        startDate: Date;
        endDate: Date;
        warehouseIds?: readonly number[];
        limit?: number;
    }) => {
        let query = dbClient
            .selectFrom('inventory.rekon_used_header as ruh')
            .innerJoin('inventory.rekon_used_list as rul', 'rul.rekon_used_id', 'ruh.id')
            .innerJoin('inventory.materials as m', (join) =>
                join.on(
                    sql<boolean>`TRIM(${sql.ref('m.code')}) = TRIM(${sql.ref('rul.designator_id')})`
                )
            )
            .select([
                'ruh.id as header_id',
                'rul.id as item_id',
                'ruh.create_at as created_at',
                'ruh.id_trx',
                'ruh.id_pemakaian',
                'ruh.name_gudang as warehouse_name',
                'ruh.nik_teknisi',
                'ruh.wo_type',
                'ruh.wo_number',
                'rul.out_sap as sap_number',
                'm.code as material_code',
                'm.description as material_name',
                'rul.qty',
            ])
            .where('ruh.create_at', '<=', params.endDate)
            .where('ruh.create_at', '>', params.startDate)
            .orderBy('ruh.create_at', 'desc');

        if (params.warehouseIds !== undefined) {
            if (params.warehouseIds.length === 0) return [];
            query = query
                .innerJoin('inventory.sap_out_header as soh', (join) =>
                    join.on(
                        sql<boolean>`TRIM(${sql.ref('soh.sap_number')}) = TRIM(${sql.ref('rul.out_sap')})`
                    )
                )
                .where(
                    sql<boolean>`${sql.ref('soh.warehouse_id')} = ANY(${params.warehouseIds as number[]}::int[])`
                );
        }

        const data = await query.limit(params.limit ?? 500).execute();
        return data.map((item) => ({
            header_id: Number(item.header_id),
            item_id: Number(item.item_id),
            created_at: item.created_at ? new Date(item.created_at).toISOString() : null,
            trx_id: String(item.id_trx),
            id_pemakaian: String(item.id_pemakaian),
            warehouse_name: String(item.warehouse_name),
            nik: String(item.nik_teknisi),
            type: String(item.wo_type),
            workorder: String(item.wo_number),
            sap_number: String(item.sap_number),
            material_code: String(item.material_code),
            material_name: String(item.material_name),
            qty: Number(item.qty),
        }));
    },

    /**
     * Get Old Hasil Rekon (transaction_used_header) with date range and optional warehouse scoping
     */
    getOldHasilRekon: async (params: {
        startDate: Date;
        endDate: Date;
        warehouseIds?: readonly number[];
        limit?: number;
    }) => {
        let query = dbClient
            .selectFrom('inventory.transaction_used_header as tuh')
            .innerJoin('inventory.transaction_used_item as tui', 'tui.used_id', 'tuh.id')
            .innerJoin('inventory.sap_out_header as soh', 'soh.id', 'tuh.sap_out_id')
            .innerJoin('inventory.materials as m', 'm.id', 'tui.designator_id')
            .select([
                'tuh.id as header_id',
                'tui.id as item_id',
                'soh.id as sap_out_id',
                'tui.created_at',
                'tuh.id_trx',
                'soh.sap_number',
                'tuh.name_wh as warehouse_name',
                'tuh.nik_teknisi',
                'tuh.wo_type',
                'tuh.wo_number',
                'm.code as material_code',
                'm.description as material_name',
                'm.id as designator_id',
                'tui.qty',
            ])
            .where('tui.created_at', '<=', params.endDate)
            .where('tui.created_at', '>', params.startDate)
            .orderBy('tui.created_at', 'desc');

        if (params.warehouseIds !== undefined) {
            if (params.warehouseIds.length === 0) return [];
            query = query.where(
                sql<boolean>`${sql.ref('soh.warehouse_id')} = ANY(${params.warehouseIds as number[]}::int[])`
            );
        }

        const data = await query.limit(params.limit ?? 500).execute();
        return data.map((item) => ({
            header_id: Number(item.header_id),
            item_id: Number(item.item_id),
            sap_out_id: Number(item.sap_out_id),
            designator_id: Number(item.designator_id),
            created_at: item.created_at ? new Date(item.created_at).toISOString() : null,
            trx_id: String(item.id_trx),
            sap_number: String(item.sap_number),
            warehouse_name: String(item.warehouse_name),
            nik: String(item.nik_teknisi),
            type: String(item.wo_type),
            workorder: String(item.wo_number),
            material_code: String(item.material_code),
            material_name: String(item.material_name),
            qty: Number(item.qty),
        }));
    },

    /**
     * Get paginated hasil rekon combining new and old transactions with per-branch predicate
     * & Top-N pushdown so PostgreSQL avoids scanning 30k+ joined rows per page load.
     */
    getHasilRekonPaginated: async (options: HasilRekonPaginatedFilter) => {
        const { page, pageSize, offset } = parsePaginationParams(options.page, options.pageSize);
        const branchLimit = offset + pageSize;

        if (options.warehouseIds !== undefined && options.warehouseIds.length === 0) {
            return {
                items: [],
                total: 0,
                page,
                pageSize,
                totalPages: 0,
            };
        }

        const branch1Conds: ReturnType<typeof sql>[] = [];
        const branch2Conds: ReturnType<typeof sql>[] = [];

        const needBranch1SapJoin = options.warehouseIds !== undefined;
        if (options.warehouseIds !== undefined) {
            branch1Conds.push(sql`soh.warehouse_id = ANY(${options.warehouseIds}::int[])`);
            branch2Conds.push(sql`soh.warehouse_id = ANY(${options.warehouseIds}::int[])`);
        }

        if (options.warehouse && options.warehouse !== 'all') {
            const aliasDir = await getWarehouseAliasDirectory();
            const whList = expandWarehouseAliases(options.warehouse, aliasDir.groups);
            branch1Conds.push(sql`ruh.name_gudang = ANY(${whList}::text[])`);
            branch2Conds.push(sql`tuh.name_wh = ANY(${whList}::text[])`);
        }

        if (options.type && options.type !== 'all') {
            branch1Conds.push(sql`ruh.wo_type::text = ${options.type}`);
            branch2Conds.push(sql`tuh.wo_type::text = ${options.type}`);
        }

        if (options.material && options.material !== 'all') {
            branch1Conds.push(sql`m.code = ${options.material}`);
            branch2Conds.push(sql`m.code = ${options.material}`);
        }

        if (options.startDate) {
            const bounds = getWibDayBounds(options.startDate);
            if (bounds) {
                branch1Conds.push(sql`ruh.create_at >= ${bounds.start}`);
                branch2Conds.push(sql`tui.created_at >= ${bounds.start}`);
            }
        }

        if (options.endDate) {
            const bounds = getWibDayBounds(options.endDate);
            if (bounds) {
                branch1Conds.push(sql`ruh.create_at <= ${bounds.end}`);
                branch2Conds.push(sql`tui.created_at <= ${bounds.end}`);
            }
        }

        if (options.search?.trim()) {
            const s = `%${options.search.trim()}%`;
            branch1Conds.push(sql`(
                ruh.id_trx ILIKE ${s} OR
                rul.out_sap ILIKE ${s} OR
                ruh.nik_teknisi ILIKE ${s} OR
                ruh.wo_number ILIKE ${s}
            )`);
            branch2Conds.push(sql`(
                tuh.id_trx ILIKE ${s} OR
                soh.sap_number ILIKE ${s} OR
                tuh.nik_teknisi ILIKE ${s} OR
                tuh.wo_number ILIKE ${s}
            )`);
        }

        const branch1WhereSql =
            branch1Conds.length > 0 ? sql`WHERE ${sql.join(branch1Conds, sql` AND `)}` : sql``;
        const branch2WhereSql =
            branch2Conds.length > 0 ? sql`WHERE ${sql.join(branch2Conds, sql` AND `)}` : sql``;

        const branch1SapJoinSql = needBranch1SapJoin
            ? sql`INNER JOIN inventory.sap_out_header soh ON soh.sap_number = TRIM(rul.out_sap)`
            : sql``;
        const needBranch1MaterialCountJoin = Boolean(
            options.material && options.material !== 'all'
        );
        const branch1MaterialCountJoinSql = needBranch1MaterialCountJoin
            ? sql`JOIN inventory.materials m ON m.code = TRIM(rul.designator_id)`
            : sql``;

        const dataQuery = sql<Record<string, unknown>>`
            SELECT
                header_id,
                item_id,
                sap_out_id,
                designator_id,
                created_at,
                trx_id,
                sap_number,
                warehouse_name,
                nik,
                type,
                workorder,
                material_code,
                material_name,
                qty,
                is_new_rekon as "isNewRekon"
            FROM (
                (
                    SELECT
                        ruh.id as header_id,
                        rul.id as item_id,
                        null::bigint as sap_out_id,
                        null::bigint as designator_id,
                        ruh.create_at as created_at,
                        ruh.id_trx as trx_id,
                        rul.out_sap as sap_number,
                        ruh.name_gudang as warehouse_name,
                        ruh.nik_teknisi as nik,
                        ruh.wo_type::text as type,
                        ruh.wo_number as workorder,
                        m.code as material_code,
                        m.description as material_name,
                        rul.qty,
                        true as is_new_rekon
                    FROM inventory.rekon_used_header ruh
                    JOIN inventory.rekon_used_list rul ON rul.rekon_used_id = ruh.id
                    JOIN inventory.materials m ON m.code = TRIM(rul.designator_id)
                    ${branch1SapJoinSql}
                    ${branch1WhereSql}
                    ORDER BY ruh.create_at DESC
                    LIMIT ${branchLimit}
                )
                UNION ALL
                (
                    SELECT
                        tuh.id as header_id,
                        tui.id as item_id,
                        soh.id as sap_out_id,
                        m.id as designator_id,
                        tui.created_at as created_at,
                        tuh.id_trx as trx_id,
                        soh.sap_number,
                        tuh.name_wh as warehouse_name,
                        tuh.nik_teknisi as nik,
                        tuh.wo_type::text as type,
                        tuh.wo_number as workorder,
                        m.code as material_code,
                        m.description as material_name,
                        tui.qty,
                        false as is_new_rekon
                    FROM inventory.transaction_used_header tuh
                    JOIN inventory.transaction_used_item tui ON tui.used_id = tuh.id
                    JOIN inventory.sap_out_header soh ON soh.id = tuh.sap_out_id
                    JOIN inventory.materials m ON m.id = tui.designator_id
                    ${branch2WhereSql}
                    ORDER BY tui.created_at DESC
                    LIMIT ${branchLimit}
                )
            ) top_combined
            ORDER BY created_at DESC
            LIMIT ${pageSize} OFFSET ${offset}
        `;

        const countQuery = sql<{ total: string }>`
            SELECT (
                (
                    SELECT COUNT(*)
                    FROM inventory.rekon_used_header ruh
                    JOIN inventory.rekon_used_list rul ON rul.rekon_used_id = ruh.id
                    ${branch1MaterialCountJoinSql}
                    ${branch1SapJoinSql}
                    ${branch1WhereSql}
                ) + (
                    SELECT COUNT(*)
                    FROM inventory.transaction_used_header tuh
                    JOIN inventory.transaction_used_item tui ON tui.used_id = tuh.id
                    JOIN inventory.sap_out_header soh ON soh.id = tuh.sap_out_id
                    JOIN inventory.materials m ON m.id = tui.designator_id
                    ${branch2WhereSql}
                )
            )::text as total
        `;

        const [dataRes, countRes] = await Promise.all([
            dataQuery.execute(dbClient),
            countQuery.execute(dbClient),
        ]);
        const total = Number(countRes.rows[0]?.total ?? 0);

        const items: HasilRekonItem[] = dataRes.rows.map((r) => ({
            header_id: Number(r.header_id),
            item_id: Number(r.item_id),
            sap_out_id: r.sap_out_id ? Number(r.sap_out_id) : undefined,
            designator_id: r.designator_id ? Number(r.designator_id) : undefined,
            created_at: r.created_at
                ? new Date(r.created_at as string | number | Date).toISOString()
                : null,
            trx_id: r.trx_id ? String(r.trx_id) : null,
            sap_number: r.sap_number ? String(r.sap_number) : null,
            warehouse_name: r.warehouse_name ? String(r.warehouse_name) : null,
            nik: r.nik ? String(r.nik) : null,
            type: r.type ? String(r.type) : null,
            workorder: r.workorder ? String(r.workorder) : null,
            material_code: r.material_code ? String(r.material_code) : null,
            material_name: r.material_name ? String(r.material_name) : null,
            qty: r.qty !== null && r.qty !== undefined ? Number(r.qty) : 0,
            isNewRekon: Boolean(r.isNewRekon),
        }));

        return {
            items,
            total,
            page,
            pageSize,
            totalPages: Math.ceil(total / pageSize),
        };
    },

    /**
     * Get distinct filter options for hasil rekon (warehouses, materials, types)
     */
    getHasilRekonFilterOptions: async (warehouseIds?: readonly number[]) => {
        if (warehouseIds !== undefined && warehouseIds.length === 0) {
            return { warehouses: [], materials: [], types: [] };
        }

        const normalizedIds =
            warehouseIds === undefined ? undefined : [...warehouseIds].sort((a, b) => a - b);
        const cacheKey = `filter:hasil_rekon:${normalizedIds === undefined ? 'all' : normalizedIds.join(',')}`;
        return getOrSetLru(
            masterDataLru,
            cacheKey,
            async () => {
                const whFilterRekon =
                    normalizedIds === undefined
                        ? sql``
                        : sql`AND soh.warehouse_id = ANY(${normalizedIds}::int[])`;
                const whFilterTuh =
                    normalizedIds === undefined
                        ? sql``
                        : sql`AND soh.warehouse_id = ANY(${normalizedIds}::int[])`;

                const [whRes, typeRes, mats] = await Promise.all([
                    sql<{ name: string | null }>`
                        SELECT DISTINCT name
                        FROM (
                            SELECT NULLIF(TRIM(ruh.name_gudang), '') AS name
                            FROM inventory.rekon_used_header ruh
                            ${
                                warehouseIds === undefined
                                    ? sql``
                                    : sql`JOIN inventory.rekon_used_list rul ON rul.rekon_used_id = ruh.id
                                          JOIN inventory.sap_out_header soh ON soh.sap_number = TRIM(rul.out_sap)`
                            }
                            WHERE NULLIF(TRIM(ruh.name_gudang), '') IS NOT NULL
                            ${whFilterRekon}
                            UNION
                            SELECT NULLIF(TRIM(tuh.name_wh), '') AS name
                            FROM inventory.transaction_used_header tuh
                            JOIN inventory.sap_out_header soh ON soh.id = tuh.sap_out_id
                            WHERE NULLIF(TRIM(tuh.name_wh), '') IS NOT NULL
                            ${whFilterTuh}
                        ) wh
                        ORDER BY name ASC
                    `.execute(dbClient),
                    sql<{ wo_type: string | null }>`
                        SELECT DISTINCT wo_type
                        FROM (
                            SELECT NULLIF(TRIM(ruh.wo_type::text), '') AS wo_type
                            FROM inventory.rekon_used_header ruh
                            ${
                                warehouseIds === undefined
                                    ? sql``
                                    : sql`JOIN inventory.rekon_used_list rul ON rul.rekon_used_id = ruh.id
                                          JOIN inventory.sap_out_header soh ON soh.sap_number = TRIM(rul.out_sap)`
                            }
                            WHERE NULLIF(TRIM(ruh.wo_type::text), '') IS NOT NULL
                            ${whFilterRekon}
                            UNION
                            SELECT NULLIF(TRIM(tuh.wo_type::text), '') AS wo_type
                            FROM inventory.transaction_used_header tuh
                            JOIN inventory.sap_out_header soh ON soh.id = tuh.sap_out_id
                            WHERE NULLIF(TRIM(tuh.wo_type::text), '') IS NOT NULL
                            ${whFilterTuh}
                        ) tp
                        ORDER BY wo_type ASC
                    `.execute(dbClient),
                    dbClient
                        .selectFrom('inventory.materials')
                        .select('code')
                        .orderBy('code', 'asc')
                        .execute(),
                ]);

                return {
                    warehouses: whRes.rows.map((w) => w.name).filter(Boolean) as string[],
                    materials: mats.map((m) => m.code).filter(Boolean) as string[],
                    types: typeRes.rows.map((t) => t.wo_type).filter(Boolean) as string[],
                };
            },
            120 * 1000
        );
    },

    /**
     * Get hasil rekon records for monthly export
     */
    getHasilRekonExport: async (params: {
        startDate: Date;
        endDate: Date;
        warehouseIds?: readonly number[];
        orderDirection?: 'asc' | 'desc';
    }) => {
        const orderDir = params.orderDirection === 'desc' ? sql`DESC` : sql`ASC`;
        const whereConditions: ReturnType<typeof sql>[] = [
            sql`created_at >= ${params.startDate}`,
            sql`created_at <= ${params.endDate}`,
        ];

        if (params.warehouseIds !== undefined) {
            if (params.warehouseIds.length === 0) return [];
            whereConditions.push(sql`wh_id = ANY(${params.warehouseIds})`);
        }

        const whereSql = sql`WHERE ${sql.join(whereConditions, sql` AND `)}`;

        const baseCte = sql`
            WITH combined AS (
                SELECT 
                    ruh.id as header_id,
                    rul.id as item_id,
                    ruh.create_at as created_at,
                    ruh.id_trx as trx_id,
                    rul.out_sap as sap_number,
                    ruh.name_gudang as warehouse_name,
                    ruh.nik_teknisi as nik,
                    ruh.wo_type::text as type,
                    ruh.wo_number as workorder,
                    m.code as material_code,
                    m.description as material_name,
                    rul.qty,
                    soh.warehouse_id as wh_id
                FROM inventory.rekon_used_header ruh
                JOIN inventory.rekon_used_list rul ON rul.rekon_used_id = ruh.id
                JOIN inventory.materials m ON m.code = TRIM(rul.designator_id)
                LEFT JOIN inventory.sap_out_header soh ON soh.sap_number = TRIM(rul.out_sap)
                UNION ALL
                SELECT 
                    tuh.id as header_id,
                    tui.id as item_id,
                    tui.created_at as created_at,
                    tuh.id_trx as trx_id,
                    soh.sap_number,
                    tuh.name_wh as warehouse_name,
                    tuh.nik_teknisi as nik,
                    tuh.wo_type::text as type,
                    tuh.wo_number as workorder,
                    m.code as material_code,
                    m.description as material_name,
                    tui.qty,
                    soh.warehouse_id as wh_id
                FROM inventory.transaction_used_header tuh
                JOIN inventory.transaction_used_item tui ON tui.used_id = tuh.id
                JOIN inventory.sap_out_header soh ON soh.id = tuh.sap_out_id
                JOIN inventory.materials m ON m.id = tui.designator_id
            )
        `;

        const query = sql<{
            created_at: Date | string | null;
            trx_id: string | null;
            sap_number: string | null;
            warehouse_name: string | null;
            nik: string | null;
            type: string | null;
            workorder: string | null;
            material_code: string | null;
            material_name: string | null;
            qty: number | null;
        }>`
            ${baseCte}
            SELECT 
                created_at,
                trx_id,
                sap_number,
                warehouse_name,
                nik,
                type,
                workorder,
                material_code,
                material_name,
                qty
            FROM combined
            ${whereSql}
            ORDER BY created_at ${orderDir}
        `;

        const res = await query.execute(dbClient);
        return res.rows.map((row) => ({
            created_at: row.created_at ? new Date(row.created_at).toISOString() : null,
            trx_id: row.trx_id ? String(row.trx_id) : null,
            sap_number: row.sap_number ? String(row.sap_number) : null,
            warehouse_name: row.warehouse_name ? String(row.warehouse_name) : null,
            nik: row.nik ? String(row.nik) : null,
            type: row.type ? String(row.type) : null,
            workorder: row.workorder ? String(row.workorder) : null,
            material_code: row.material_code ? String(row.material_code) : null,
            material_name: row.material_name ? String(row.material_name) : null,
            qty: row.qty !== null && row.qty !== undefined ? Number(row.qty) : 0,
        }));
    },
});

export type HasilRekonRepository = ReturnType<typeof createHasilRekonRepository>;
