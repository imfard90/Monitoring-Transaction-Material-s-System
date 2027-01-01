'use server';

import { sql } from 'kysely';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-server';
import { encryptedCache } from '@/lib/cache/encryptedCache';
import { getWibDayBounds, toWibDateString } from '@/lib/date-wib';
import { db } from '@/lib/db/db';
import { actionLogger } from '@/lib/logger';
import { canAccessWarehouse, resolveWarehouseScope, warehouseScopeCacheKey } from '@/lib/policies';

const getOutMaterialLineChartDataSchema = z.object({
    wh_id: z.union([z.literal('all'), z.string().regex(/^\d+$/)]),
    limit: z.number().int().positive().max(50).default(20),
});

export interface TopOutMatRow {
    material_code: string | null;
    material_name: string | null;
    material_unit: string | null;
    total_qty: number;
}

export interface OutMatDailyRow {
    material_code: string | null;
    material_name: string | null;
    material_unit: string | null;
    date_val: string;
    total_qty: number;
}

export interface OutMaterialLineChartPayload {
    topMats: TopOutMatRow[];
    dailyData: OutMatDailyRow[];
    startDate: string;
}

export async function getOutMaterialLineChartData(wh_id: string, limit: number = 20) {
    const user = await getSessionUser();
    const parsed = getOutMaterialLineChartDataSchema.safeParse({ wh_id, limit });
    if (!parsed.success) {
        actionLogger.warn('Invalid params for getOutMaterialLineChartData', {
            issues: parsed.error.issues,
        });
        return { success: false, error: 'Invalid parameters' };
    }
    const validLimit = parsed.data.limit;
    const validWhId = parsed.data.wh_id;
    const scope = resolveWarehouseScope(user);
    if (scope.kind === 'none') {
        const todayYmd = toWibDateString(new Date()) ?? new Date().toISOString().slice(0, 10);
        return { success: true, data: { topMats: [], dailyData: [], startDate: todayYmd } };
    }
    if (
        scope.kind === 'scoped' &&
        validWhId !== 'all' &&
        !canAccessWarehouse(user, Number(validWhId))
    ) {
        return { success: false, error: 'Akses gudang ditolak' };
    }

    try {
        const todayWib = toWibDateString(new Date()) ?? new Date().toISOString().slice(0, 10);
        const cacheKey = `out_material_line_${warehouseScopeCacheKey(scope)}_${validWhId}_${validLimit}_${todayWib}`;
        const cached = await encryptedCache.getGeneral<OutMaterialLineChartPayload>(
            'dashboard',
            cacheKey
        );
        if (cached) {
            return { success: true, data: cached };
        }

        const startAnchor = new Date(`${todayWib}T00:00:00.000Z`);
        startAnchor.setUTCDate(startAnchor.getUTCDate() - 29);
        const startYmd = startAnchor.toISOString().slice(0, 10);
        const thirtyDaysAgo =
            getWibDayBounds(startYmd)?.start ?? new Date(`${startYmd}T00:00:00.000+07:00`);

        // First find top materials
        let topMatQuery = db
            .selectFrom('inventory.sap_out_items as soi')
            .innerJoin('inventory.sap_out_header as soh', 'soh.id', 'soi.header_id')
            .innerJoin('inventory.materials as m', 'm.id', 'soi.designator_id')
            .select([
                'm.code as material_code',
                'm.description as material_name',
                'm.unit as material_unit',
                sql<number>`SUM(soi.qty_req)`.as('total_qty'),
            ])
            .where(sql`COALESCE(soh.sap_time, soh.request_time)`, '>=', thirtyDaysAgo)
            .groupBy(['m.code', 'm.description', 'm.unit'])
            .orderBy('total_qty', 'desc')
            .limit(validLimit);

        if (validWhId !== 'all') {
            topMatQuery = topMatQuery.where('soh.warehouse_id', '=', Number(validWhId));
        } else if (scope.kind === 'scoped') {
            topMatQuery = topMatQuery.where(
                sql<boolean>`${sql.ref('soh.warehouse_id')} = ANY(${scope.ids}::int[])`
            );
        }

        const topMats = await topMatQuery.execute();
        const topMatCodes = topMats
            .map((t) => t.material_code)
            .filter((code): code is string => Boolean(code));

        if (topMatCodes.length === 0) {
            return {
                success: true,
                data: { topMats: [], dailyData: [], startDate: startYmd },
            };
        }

        // Then get daily data for these top materials in Asia/Jakarta calendar days
        let dailyQuery = db
            .selectFrom('inventory.sap_out_items as soi')
            .innerJoin('inventory.sap_out_header as soh', 'soh.id', 'soi.header_id')
            .innerJoin('inventory.materials as m', 'm.id', 'soi.designator_id')
            .select([
                'm.code as material_code',
                'm.description as material_name',
                'm.unit as material_unit',
                sql<string>`TO_CHAR((COALESCE(soh.sap_time, soh.request_time)) AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD')`.as(
                    'date_val'
                ),
                sql<number>`COALESCE(SUM(soi.qty_req), 0)`.as('total_qty'),
            ])
            .where(sql`COALESCE(soh.sap_time, soh.request_time)`, '>=', thirtyDaysAgo)
            .where(sql<boolean>`${sql.ref('m.code')} = ANY(${topMatCodes}::text[])`)
            .groupBy([
                'm.code',
                'm.description',
                'm.unit',
                sql`TO_CHAR((COALESCE(soh.sap_time, soh.request_time)) AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD')`,
            ]);

        if (validWhId !== 'all') {
            dailyQuery = dailyQuery.where('soh.warehouse_id', '=', Number(validWhId));
        } else if (scope.kind === 'scoped') {
            dailyQuery = dailyQuery.where(
                sql<boolean>`${sql.ref('soh.warehouse_id')} = ANY(${scope.ids}::int[])`
            );
        }

        const dailyData = await dailyQuery.execute();
        const payload: OutMaterialLineChartPayload = { topMats, dailyData, startDate: startYmd };
        await encryptedCache.setGeneral('dashboard', payload, cacheKey, 60);

        return { success: true, data: payload };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to fetch out material line chart data:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
}
