'use server';

import { sql } from 'kysely';
import { getSessionUser, type SessionUser } from '@/lib/auth-server';
import { getOrSetLru, masterDataLru } from '@/lib/cache/lru-cache';
import { db } from '@/lib/db/db';
import { actionLogger } from '@/lib/logger';
import {
    canAccessInOutTagHeaderScope,
    canAccessWarehouse,
    canCreateInOutTag,
    canViewInOutTag,
    hasPermission,
    resolveWarehouseScope,
    warehouseScopeCacheKey,
} from '@/lib/policies';
import { inventoryRepository } from '@/lib/repositories/inventory.repository';
import type { InOutTagItem } from '@/lib/types/inventory';

async function canReadTagHeader(
    user: SessionUser,
    headerId: number,
    kind: 'inout' | 'return'
): Promise<boolean> {
    if (!canViewInOutTag(user) && !(kind === 'return' && hasPermission(user, 'return:approve'))) {
        return false;
    }

    const scope = resolveWarehouseScope(user);
    if (scope.kind === 'all') return true;
    if (scope.kind === 'none') return false;

    if (kind === 'return') {
        const ret = await db
            .selectFrom('inventory.return_material_header')
            .select('warehouse_id')
            .where('id', '=', String(headerId))
            .executeTakeFirst();
        if (!ret?.warehouse_id) return false;
        return scope.ids.includes(Number(ret.warehouse_id));
    }

    const header = await db
        .selectFrom('inventory.inout_tag_header as h')
        .leftJoin('inventory.mas_wh as wh_from', 'wh_from.id', 'h.from_wh_id')
        .leftJoin('inventory.mas_wh as wh_to', 'wh_to.id', 'h.to_wh_id')
        .select([
            'h.from_wh_id',
            'h.to_wh_id',
            'wh_from.pic_1 as from_pic_1',
            'wh_from.pic_2 as from_pic_2',
            'wh_to.pic_1 as to_pic_1',
            'wh_to.pic_2 as to_pic_2',
        ])
        .where('h.id', '=', String(headerId))
        .executeTakeFirst();

    if (!header) return false;
    if (canAccessInOutTagHeaderScope(user, header.from_wh_id, header.to_wh_id)) {
        return true;
    }

    return (
        header.from_pic_1 === user.nik ||
        header.from_pic_2 === user.nik ||
        header.to_pic_1 === user.nik ||
        header.to_pic_2 === user.nik
    );
}

export async function getInOutTagItems(headerId: number, type?: string) {
    try {
        const user = await getSessionUser();
        const kind = type === 'return' ? 'return' : 'inout';
        if (!(await canReadTagHeader(user, headerId, kind))) {
            return { success: false, data: [] as InOutTagItem[], error: 'Akses ditolak.' };
        }

        let items: InOutTagItem[];
        if (type === 'return') {
            const rawReturnItems = await db
                .selectFrom('inventory.return_material_items as i')
                .leftJoin('inventory.materials as m', 'm.id', 'i.designator_id')
                .select([
                    'i.id',
                    'i.qty',
                    'm.code as designator_code',
                    'm.description as material_description',
                ])
                .where('i.header_id', '=', String(headerId))
                .execute();

            // Map to match InOutTagItem structure
            items = rawReturnItems.map((item) => ({
                ...item,
                action: 'request' as const, // Return material items are considered 'request' in this context
            }));
        } else {
            const rawItems = await db
                .selectFrom('inventory.inout_tag_items as i')
                .leftJoin('inventory.materials as m', 'm.id', 'i.designator_id')
                .select([
                    'i.id',
                    'i.action',
                    'i.qty',
                    'm.code as designator_code',
                    'm.description as material_description',
                ])
                .where('i.header_id', '=', String(headerId))
                .execute();

            items = rawItems.map((item) => ({
                ...item,
                action: item.action as 'request' | 'send' | 'accept',
            }));
        }

        return { success: true, data: items };
    } catch (error) {
        actionLogger.error(
            'Error fetching tag items:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, data: [] };
    }
}

export async function getWarehouses() {
    try {
        const user = await getSessionUser();
        if (!canViewInOutTag(user)) {
            return { success: false, data: [] };
        }

        const whs = await inventoryRepository.listWarehouses();
        return { success: true, data: whs };
    } catch (error) {
        actionLogger.error(
            'Error fetching warehouses:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, data: [] };
    }
}

export async function getMaterials() {
    try {
        const user = await getSessionUser();
        if (!canViewInOutTag(user)) {
            return { success: false, data: [] };
        }

        const mats = await inventoryRepository.listMaterials();
        return { success: true, data: mats };
    } catch (error) {
        actionLogger.error(
            'Error fetching materials:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, data: [] };
    }
}

export async function getMaterialsWithStock(fromWhId?: number | null) {
    try {
        const user = await getSessionUser();
        if (!canCreateInOutTag(user)) {
            if (
                !canViewInOutTag(user) ||
                !fromWhId ||
                !canAccessWarehouse(user, Number(fromWhId))
            ) {
                return { success: false, data: [] };
            }
        }

        // If no WH selected, or vendor, return all materials with stock ~
        let checkStock = false;

        if (fromWhId) {
            const wh = await db
                .selectFrom('inventory.mas_wh')
                .select('check_stock')
                .where('id', '=', Number(fromWhId))
                .executeTakeFirst();
            if (wh?.check_stock) {
                checkStock = true;
            }
        }

        if (checkStock) {
            // Check stock
            const mats = await db
                .selectFrom('inventory.materials as m')
                .innerJoin('inventory.stock_balance as sb', 'sb.designator_id', 'm.id')
                .selectAll('m')
                .select('sb.qty_stock')
                .where('sb.warehouse_id', '=', Number(fromWhId))
                .where('sb.qty_stock', '>', 0)
                .execute();

            return { success: true, data: mats };
        } else {
            const mats = await db.selectFrom('inventory.materials').selectAll().execute();
            const data = mats.map((m) => ({ ...m, qty_stock: '~' }));
            return { success: true, data };
        }
    } catch (error) {
        actionLogger.error(
            'Error fetching materials with stock:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, data: [] };
    }
}

export async function getInoutTagItemsByHeaderId(headerId: number) {
    try {
        const user = await getSessionUser();
        if (!(await canReadTagHeader(user, headerId, 'inout'))) {
            return { success: false, error: 'Akses ditolak.' };
        }

        const items = await db
            .selectFrom('inventory.inout_tag_items as items')
            .innerJoin('inventory.materials as mat', 'items.designator_id', 'mat.id')
            .select([
                'items.id',
                'items.header_id',
                'items.action',
                'items.action_id',
                'items.designator_id',
                'items.qty',
                'mat.code as material_code',
                'mat.description as material_description',
                'mat.unit as material_unit',
            ])
            .where('items.header_id', '=', String(headerId))
            .execute();

        return { success: true, data: items };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to fetch tag items:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
}

export async function getReturnMaterialItemsByHeaderId(headerId: number) {
    try {
        const user = await getSessionUser();
        if (!(await canReadTagHeader(user, headerId, 'return'))) {
            return { success: false, data: [], error: 'Akses ditolak.' };
        }

        const items = await db
            .selectFrom('inventory.return_material_items as ri')
            .innerJoin('inventory.materials as m', 'm.id', 'ri.designator_id')
            .select([
                'ri.id',
                'ri.designator_id',
                'ri.qty',
                'm.code as material_code',
                'm.description as material_description',
                'm.unit as material_unit',
            ])
            .where('ri.header_id', '=', String(headerId))
            .execute();

        return { success: true, data: items };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to fetch return material items:',
            error instanceof Error ? error : new Error(String(error))
        );
        return {
            success: false,
            data: [],
            error: error instanceof Error ? error.message : 'Unknown error',
        };
    }
}

export async function getInOutTagFilterOptions() {
    try {
        const user = await getSessionUser();
        if (!canViewInOutTag(user)) return { toWhOptions: [] };
        const scope = resolveWarehouseScope(user);
        if (scope.kind === 'none') return { toWhOptions: [] };
        const toWhOptions = await getOrSetLru(
            masterDataLru,
            `filter:inout_tag:${warehouseScopeCacheKey(scope)}`,
            async () => {
                let whQuery = db
                    .selectFrom('inventory.inout_tag_header as h')
                    .innerJoin('inventory.mas_wh as wh', 'wh.id', 'h.to_wh_id')
                    .select('wh.name')
                    .distinct()
                    .orderBy('wh.name', 'asc');
                if (scope.kind === 'scoped') {
                    whQuery = whQuery.where(
                        sql<boolean>`${sql.ref('h.to_wh_id')} = ANY(${scope.ids}::int[])`
                    );
                }
                const whs = await whQuery.execute();
                return Array.from(new Set(whs.map((w) => w.name).filter(Boolean))) as string[];
            },
            120 * 1000
        );
        return { toWhOptions };
    } catch (error) {
        actionLogger.error(
            'Error fetching inout tag filter options:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { toWhOptions: [] };
    }
}
