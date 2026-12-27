/**
 * NTE Repository — active read & warehouse mapping queries for NTE/SCMT.
 * Manual NTE TAG/Return/Install write SPs and legacy pages were retired in favor of SCMT ELT.
 */

import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import type { DB } from '@/lib/db/database.types';
import '@/lib/db/database.types.nte';
import { db } from '@/lib/db/db';

export const createNteRepository = (_db: Kysely<DB>) => ({
    getStockSummary: (params: { warehouseIds: number[] | null; limit: number; offset: number }) =>
        // Window total must wrap the grouped rows so pagination counts groups, not SNs.
        sql<{
            branch: string;
            gudang: string;
            owner: string;
            type: string;
            merek: string;
            type_sn: string;
            jumlah: string;
            total_count: string;
        }>`
            WITH grouped_stock AS (
                SELECT COALESCE(w.branch, 'Lamongan') AS branch,
                       REPLACE(address.ui_label, 'Karangpilang', 'Bambe') AS gudang,
                       sn.owner::text AS owner,
                       item.type,
                       item.merek,
                       item.type_sn,
                       COUNT(*)::text AS jumlah
                FROM nte_inventory.mas_sn_nte sn
                JOIN nte_inventory.mas_address_nte address ON address.address_name = sn.address
                JOIN nte_inventory.mas_status_nte st ON st.status_code = sn.inventory_status
                JOIN nte_inventory.mas_item_nte item ON item.id = sn.item_id
                LEFT JOIN inventory.mas_wh w ON w.id = address.mapping_mas_wh
                WHERE address.sync_enabled = TRUE
                  AND st.is_stock_available = TRUE
                  AND (${params.warehouseIds}::integer[] IS NULL OR address.mapping_mas_wh = ANY(${params.warehouseIds}::integer[]))
                GROUP BY COALESCE(w.branch, 'Lamongan'),
                         REPLACE(address.ui_label, 'Karangpilang', 'Bambe'),
                         sn.owner,
                         item.type,
                         item.merek,
                         item.type_sn
            )
            SELECT *, COUNT(*) OVER()::text AS total_count
            FROM grouped_stock
            ORDER BY branch, gudang, owner, type, merek, type_sn
            LIMIT ${params.limit} OFFSET ${params.offset}
        `.execute(_db),

    getAddressByName: (addressName: string) =>
        sql`
            SELECT address_name, is_active, mapping_mas_wh
            FROM nte_inventory.mas_address_nte
            WHERE address_name = ${addressName}
        `.execute(_db),

    listAddressWarehouseMappings: () =>
        sql`
            SELECT address_name, owner, ui_label, mapping_mas_wh
            FROM nte_inventory.mas_address_nte
            ORDER BY ui_label
        `.execute(_db),

    listInventoryWarehouses: () =>
        sql`
            SELECT id, name
            FROM inventory.mas_wh
            ORDER BY name
        `.execute(_db),

    getInventoryWarehouse: (warehouseId: number) =>
        sql`
            SELECT id, name
            FROM inventory.mas_wh
            WHERE id = ${warehouseId}
        `.execute(_db),

    updateAddressWarehouseMapping: (addressName: string, warehouseId: number | null) =>
        sql`
            UPDATE nte_inventory.mas_address_nte
            SET mapping_mas_wh = ${warehouseId}
            WHERE address_name = ${addressName}
        `.execute(_db),

    getAddressWarehouseMapping: (addressName: string) =>
        sql<{ address_name: string; mapping_mas_wh: number | null }>`
            SELECT address_name, mapping_mas_wh
            FROM nte_inventory.mas_address_nte
            WHERE address_name = ${addressName}
        `.execute(_db),
});

export const nteRepository = createNteRepository(db);
