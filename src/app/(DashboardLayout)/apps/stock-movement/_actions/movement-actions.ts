'use server';

import { sql } from 'kysely';
import { getSessionUser } from '@/lib/auth-server';
import { getOrSetLru, masterDataLru } from '@/lib/cache/lru-cache';
import { db } from '@/lib/db/db';
import { actionLogger } from '@/lib/logger';
import { resolveWarehouseScope, warehouseScopeCacheKey } from '@/lib/policies';
import { parsePaginationParams } from '@/lib/utils/pagination';

export interface GetStockMovementsOptions {
    page?: number;
    pageSize?: number;
    search?: string;
    warehouse?: string;
    material?: string;
    types?: string[];
    startDate?: string;
    endDate?: string;
}

export interface StockMovementPaginationData {
    movements: Array<{
        id: number;
        created_at: Date | string;
        movement_type: string;
        qty_delta: number;
        qty_after: number;
        reference_trx: string | null;
        notes: string | null;
        created_by: string | null;
        warehouse_name: string | null;
        material_code: string | null;
        material_name: string | null;
    }>;
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
}

export async function getStockMovements(offsetMonths = 0, limitMonths = 5) {
    try {
        const { isStaff, warehouseIds } = await getSessionUser();

        const endDate = new Date();
        endDate.setMonth(endDate.getMonth() - offsetMonths);

        const startDate = new Date();
        startDate.setMonth(startDate.getMonth() - (offsetMonths + limitMonths));

        let query = db
            .selectFrom('inventory.stock_movement as sm')
            .leftJoin('inventory.mas_wh as w', 'w.id', 'sm.warehouse_id')
            .leftJoin('inventory.materials as m', 'm.id', 'sm.designator_id')
            .select([
                'sm.id',
                'sm.created_at',
                'sm.movement_type',
                'sm.qty_delta',
                'sm.qty_after',
                'sm.reference_trx',
                'sm.notes',
                'sm.created_by',
                'w.name as warehouse_name',
                'm.code as material_code',
                'm.description as material_name',
            ])
            .where('sm.created_at', '<=', endDate)
            .where('sm.created_at', '>', startDate)
            .orderBy('sm.created_at', 'desc');

        if (isStaff) {
            if (warehouseIds.length === 0) {
                return [];
            }
            query = query.where(
                sql<boolean>`${sql.ref('sm.warehouse_id')} = ANY(${warehouseIds as number[]}::int[])`
            );
        }

        const movements = await query.limit(1000).execute();
        return movements;
    } catch (error) {
        actionLogger.error(
            'Error fetching stock movements:',
            error instanceof Error ? error : new Error(String(error))
        );
        return [];
    }
}

export async function getStockMovementsPaginated(options: GetStockMovementsOptions = {}) {
    try {
        const { isStaff, warehouseIds } = await getSessionUser();
        const { page, pageSize, offset } = parsePaginationParams(options.page, options.pageSize);

        let baseQuery = db
            .selectFrom('inventory.stock_movement as sm')
            .leftJoin('inventory.mas_wh as w', 'w.id', 'sm.warehouse_id')
            .leftJoin('inventory.materials as m', 'm.id', 'sm.designator_id');

        if (isStaff) {
            if (warehouseIds.length === 0) {
                return {
                    success: true,
                    data: {
                        movements: [],
                        total: 0,
                        page,
                        pageSize,
                        totalPages: 0,
                    },
                };
            }
            baseQuery = baseQuery.where(
                sql<boolean>`${sql.ref('sm.warehouse_id')} = ANY(${warehouseIds as number[]}::int[])`
            );
        }

        if (options.warehouse && options.warehouse !== 'all') {
            baseQuery = baseQuery.where('w.name', '=', options.warehouse);
        }

        if (options.material && options.material !== 'all') {
            baseQuery = baseQuery.where('m.code', '=', options.material);
        }

        if (options.types && options.types.length > 0) {
            baseQuery = baseQuery.where(
                sql<boolean>`sm.movement_type::text = ANY(${options.types})`
            );
        }

        if (options.startDate) {
            const start = new Date(options.startDate);
            start.setHours(0, 0, 0, 0);
            baseQuery = baseQuery.where('sm.created_at', '>=', start);
        }

        if (options.endDate) {
            const end = new Date(options.endDate);
            end.setHours(23, 59, 59, 999);
            baseQuery = baseQuery.where('sm.created_at', '<=', end);
        }

        if (options.search?.trim()) {
            const searchVal = `%${options.search.trim()}%`;
            baseQuery = baseQuery.where((eb) =>
                eb.or([
                    eb('m.code', 'ilike', searchVal),
                    eb('m.description', 'ilike', searchVal),
                    eb('sm.reference_trx', 'ilike', searchVal),
                    eb('w.name', 'ilike', searchVal),
                    sql<boolean>`sm.movement_type::text ILIKE ${searchVal}`,
                ])
            );
        }

        const [countRes, rows] = await Promise.all([
            baseQuery.select((eb) => eb.fn.count('sm.id').as('total')).executeTakeFirst(),
            baseQuery
                .select([
                    'sm.id',
                    'sm.created_at',
                    'sm.movement_type',
                    'sm.qty_delta',
                    'sm.qty_after',
                    'sm.reference_trx',
                    'sm.notes',
                    'sm.created_by',
                    'w.name as warehouse_name',
                    'm.code as material_code',
                    'm.description as material_name',
                ])
                .orderBy('sm.created_at', 'desc')
                .limit(pageSize)
                .offset(offset)
                .execute(),
        ]);
        const total = Number(countRes?.total ?? 0);

        return {
            success: true,
            data: {
                movements: rows,
                total,
                page,
                pageSize,
                totalPages: Math.ceil(total / pageSize),
            },
        };
    } catch (error) {
        actionLogger.error(
            'Error fetching paginated stock movements:',
            error instanceof Error ? error : new Error(String(error))
        );
        return {
            success: false,
            error: 'Failed to fetch stock movements',
            data: {
                movements: [],
                total: 0,
                page: 1,
                pageSize: 20,
                totalPages: 0,
            },
        };
    }
}

export async function getStockMovementFilterOptions() {
    try {
        const user = await getSessionUser();
        const scope = resolveWarehouseScope(user);

        if (scope.kind === 'none') {
            return { warehouses: [], materials: [], types: [] };
        }
        const cacheKey = `filter:stock_movement:${warehouseScopeCacheKey(scope)}`;
        return await getOrSetLru(
            masterDataLru,
            cacheKey,
            async () => {
                let whQuery = db
                    .selectFrom('inventory.stock_movement as sm')
                    .innerJoin('inventory.mas_wh as w', 'w.id', 'sm.warehouse_id')
                    .select('w.name')
                    .distinct()
                    .orderBy('w.name', 'asc');
                if (scope.kind === 'scoped') {
                    whQuery = whQuery.where(
                        sql<boolean>`${sql.ref('sm.warehouse_id')} = ANY(${scope.ids}::int[])`
                    );
                }
                const [whs, mats, types] = await Promise.all([
                    whQuery.execute(),
                    db
                        .selectFrom('inventory.materials')
                        .select('code')
                        .orderBy('code', 'asc')
                        .execute(),
                    db
                        .selectFrom('inventory.stock_movement')
                        .select('movement_type')
                        .distinct()
                        .orderBy('movement_type', 'asc')
                        .execute(),
                ]);
                const warehouses = Array.from(
                    new Set(whs.map((w) => w.name).filter(Boolean))
                ) as string[];

                return {
                    warehouses,
                    materials: mats.map((m) => m.code).filter(Boolean) as string[],
                    types: types.map((t) => t.movement_type).filter(Boolean) as string[],
                };
            },
            120 * 1000
        );
    } catch (error) {
        actionLogger.error(
            'Error fetching stock movement filter options:',
            error instanceof Error ? error : new Error(String(error))
        );
        return {
            warehouses: [],
            materials: [],
            types: [],
        };
    }
}
