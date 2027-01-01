'use server';

import { sql } from 'kysely';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-server';
import { encryptedCache } from '@/lib/cache/encryptedCache';
import { getWibDayBounds, toWibDateString } from '@/lib/date-wib';
import { db } from '@/lib/db/db';
import { actionLogger } from '@/lib/logger';
import { canAccessWarehouse, resolveWarehouseScope, warehouseScopeCacheKey } from '@/lib/policies';

const getSalesOverviewDataSchema = z.object({
    wh_id: z.union([z.literal('all'), z.string().regex(/^\d+$/)]),
    daysCount: z.number().int().positive().max(90),
    endDate: z.date().refine((d) => !Number.isNaN(d.getTime()), 'Invalid endDate'),
});

export interface TopOutMaterialRow {
    material_code: string | null;
    material_name: string | null;
    material_unit: string | null;
    total_qty: number;
}

function subtractWibCalendarDays(ymd: string, deltaDays: number): string {
    const anchor = new Date(`${ymd}T00:00:00.000Z`);
    anchor.setUTCDate(anchor.getUTCDate() - deltaDays);
    return anchor.toISOString().slice(0, 10);
}

export async function getSalesOverviewData(wh_id: string, daysCount: number, endDate: Date) {
    const user = await getSessionUser();
    const parsed = getSalesOverviewDataSchema.safeParse({ wh_id, daysCount, endDate });
    if (!parsed.success) {
        actionLogger.warn('Invalid params for getSalesOverviewData', {
            issues: parsed.error.issues,
        });
        return { success: false, error: 'Invalid parameters' };
    }

    try {
        const scope = resolveWarehouseScope(user);
        if (scope.kind === 'none') {
            return { success: false, error: 'Akses gudang ditolak' };
        }
        if (
            scope.kind === 'scoped' &&
            wh_id !== 'all' &&
            !canAccessWarehouse(user, Number(wh_id))
        ) {
            return { success: false, error: 'Akses gudang ditolak' };
        }

        // Normalize endDate to WIB calendar day (YYYY-MM-DD) instead of raw ms timestamp
        // so default 15-day view shares the 300s Redis cache instead of missing on every mount.
        const endDateKey = toWibDateString(endDate);
        if (!endDateKey) {
            return { success: false, error: 'Invalid parameters' };
        }
        const cacheKey = `sales_overview_${warehouseScopeCacheKey(scope)}_${wh_id}_${daysCount}_${endDateKey}`;
        const cached = await encryptedCache.getGeneral<{
            dates: string[];
            outMaterial: number[];
            hasilRekon: number[];
        }>('dashboard', cacheKey);
        if (cached) {
            actionLogger.debug(`Cache hit for ${cacheKey}`);
            return { success: true, data: cached };
        }

        const startYmd = subtractWibCalendarDays(endDateKey, daysCount - 1);
        const startDate = new Date(`${startYmd}T00:00:00.000+07:00`);
        const effectiveEndDate =
            getWibDayBounds(endDateKey)?.end ?? new Date(`${endDateKey}T23:59:59.999+07:00`);

        // 1. Get Out Material from sap_out_items + sap_out_header
        let outQuery = db
            .selectFrom('inventory.sap_out_header as soh')
            .innerJoin('inventory.sap_out_items as soi', 'soi.header_id', 'soh.id')
            .select([
                sql<string>`TO_CHAR((COALESCE(soh.sap_time, soh.request_time)) AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD')`.as(
                    'date_val'
                ),
                sql<number>`COALESCE(SUM(soi.qty_req), 0)`.as('total_qty'),
            ])
            .where(sql`COALESCE(soh.sap_time, soh.request_time)`, '>=', startDate)
            .where(sql`COALESCE(soh.sap_time, soh.request_time)`, '<=', effectiveEndDate)
            .groupBy(
                sql`TO_CHAR((COALESCE(soh.sap_time, soh.request_time)) AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD')`
            );

        if (wh_id !== 'all') {
            outQuery = outQuery.where('soh.warehouse_id', '=', Number(wh_id));
        } else if (scope.kind === 'scoped') {
            outQuery = outQuery.where(
                sql<boolean>`${sql.ref('soh.warehouse_id')} = ANY(${scope.ids}::int[])`
            );
        }

        // 2. Prepare Hasil Rekon from transaction_used_header + rekon_used_header
        let rekonQuery = db
            .selectFrom('inventory.transaction_used_header as tu')
            .innerJoin('inventory.transaction_used_item as tui', 'tui.used_id', 'tu.id')
            .innerJoin('inventory.sap_out_header as soh', 'soh.id', 'tu.sap_out_id')
            .select([
                sql<string>`TO_CHAR(tu.created_at AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD')`.as(
                    'date_val'
                ),
                sql<number>`COALESCE(SUM(tui.qty), 0)`.as('total_qty'),
            ])
            .where('tu.created_at', '>=', startDate)
            .where('tu.created_at', '<=', effectiveEndDate)
            .groupBy(sql`TO_CHAR(tu.created_at AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD')`);

        if (wh_id !== 'all') {
            rekonQuery = rekonQuery.where('soh.warehouse_id', '=', Number(wh_id));
        } else if (scope.kind === 'scoped') {
            rekonQuery = rekonQuery.where(
                sql<boolean>`${sql.ref('soh.warehouse_id')} = ANY(${scope.ids}::int[])`
            );
        }

        let lensaRekonQuery = db
            .selectFrom('inventory.rekon_used_header as ruh')
            .innerJoin('inventory.rekon_used_list as rul', 'rul.rekon_used_id', 'ruh.id')
            .innerJoin('inventory.sap_out_header as soh', 'soh.sap_number', 'rul.out_sap')
            .select([
                sql<string>`TO_CHAR(ruh.create_at AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD')`.as(
                    'date_val'
                ),
                sql<number>`COALESCE(SUM(rul.qty), 0)`.as('total_qty'),
            ])
            .where('ruh.create_at', '>=', startDate)
            .where('ruh.create_at', '<=', effectiveEndDate)
            .groupBy(sql`TO_CHAR(ruh.create_at AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD')`);

        if (wh_id !== 'all') {
            lensaRekonQuery = lensaRekonQuery.where('soh.warehouse_id', '=', Number(wh_id));
        } else if (scope.kind === 'scoped') {
            lensaRekonQuery = lensaRekonQuery.where(
                sql<boolean>`${sql.ref('soh.warehouse_id')} = ANY(${scope.ids}::int[])`
            );
        }

        const [outData, intechRekonData, lensaRekonData] = await Promise.all([
            outQuery.execute(),
            rekonQuery.execute(),
            lensaRekonQuery.execute(),
        ]);
        const outByDate = new Map(outData.map((o) => [o.date_val, Number(o.total_qty ?? 0)]));
        const rekonData = [...intechRekonData, ...lensaRekonData].reduce((dailyTotals, row) => {
            dailyTotals.set(
                row.date_val,
                (dailyTotals.get(row.date_val) ?? 0) + Number(row.total_qty)
            );
            return dailyTotals;
        }, new Map<string, number>());

        // 3. Format dates using UTC calendar math anchored to WIB startYmd
        const dates = [];
        const outMaterial = [];
        const hasilRekon = [];
        const startAnchor = new Date(`${startYmd}T00:00:00.000Z`);

        for (let i = 0; i < daysCount; i++) {
            const d = new Date(startAnchor);
            d.setUTCDate(startAnchor.getUTCDate() + i);
            const dateStr = d.toISOString().slice(0, 10);
            dates.push(
                `${d.getUTCDate()} ${d.toLocaleString('id-ID', { month: 'short', timeZone: 'UTC' })}`
            );

            const outVal = outByDate.get(dateStr) ?? 0;
            const rekonVal = rekonData.get(dateStr) || 0;

            outMaterial.push(outVal);
            hasilRekon.push(-Number(rekonVal)); // Negative for chart layout
        }

        const finalData = { dates, outMaterial, hasilRekon };
        await encryptedCache.setGeneral('dashboard', finalData, cacheKey, 300); // Cache for 5 mins

        return { success: true, data: finalData };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to fetch sales overview:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
}

const getTopOutMaterialsSchema = z.object({
    limit: z.number().int().positive().max(50).default(7),
    warehouseId: z.union([z.literal('all'), z.string().regex(/^\d+$/)]).default('all'),
});

export async function getTopOutMaterials(limit: number = 7, warehouseId: string = 'all') {
    const user = await getSessionUser();
    const parsed = getTopOutMaterialsSchema.safeParse({ limit, warehouseId });
    if (!parsed.success) {
        actionLogger.warn('Invalid params for getTopOutMaterials', { issues: parsed.error.issues });
        return { success: false, error: 'Invalid parameters' };
    }
    const validLimit = parsed.data.limit;
    const scope = resolveWarehouseScope(user);
    if (scope.kind === 'none') return { success: true, data: [] };
    if (
        scope.kind === 'scoped' &&
        parsed.data.warehouseId !== 'all' &&
        !canAccessWarehouse(user, Number(parsed.data.warehouseId))
    ) {
        return { success: false, error: 'Akses gudang ditolak' };
    }

    try {
        const todayWib = toWibDateString(new Date()) ?? new Date().toISOString().slice(0, 10);
        const cacheKey = `top_out_materials_${warehouseScopeCacheKey(scope)}_${parsed.data.warehouseId}_${validLimit}_${todayWib}`;
        const cached = await encryptedCache.getGeneral<TopOutMaterialRow[]>('dashboard', cacheKey);
        if (cached) {
            return { success: true, data: cached };
        }

        const startYmd = subtractWibCalendarDays(todayWib, 29);
        const thirtyDaysAgo = new Date(`${startYmd}T00:00:00.000+07:00`);

        let query = db
            .selectFrom('inventory.sap_out_items as soi')
            .innerJoin('inventory.sap_out_header as soh', 'soh.id', 'soi.header_id')
            .innerJoin('inventory.materials as m', 'm.id', 'soi.designator_id')
            .select([
                'm.code as material_code',
                'm.description as material_name',
                'm.unit as material_unit',
                sql<number>`COALESCE(SUM(soi.qty_req), 0)`.as('total_qty'),
            ])
            .where(sql`COALESCE(soh.sap_time, soh.request_time)`, '>=', thirtyDaysAgo)
            .groupBy(['m.code', 'm.description', 'm.unit'])
            .orderBy('total_qty', 'desc')
            .limit(validLimit);

        if (parsed.data.warehouseId !== 'all') {
            query = query.where('soh.warehouse_id', '=', Number(parsed.data.warehouseId));
        } else if (scope.kind === 'scoped') {
            query = query.where(
                sql<boolean>`${sql.ref('soh.warehouse_id')} = ANY(${scope.ids}::int[])`
            );
        }

        const data = await query.execute();
        await encryptedCache.setGeneral('dashboard', data, cacheKey, 60);

        return { success: true, data };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to fetch top out materials:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
}
