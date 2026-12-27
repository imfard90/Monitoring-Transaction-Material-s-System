import { type ColumnType, type Generated, type Kysely, sql } from 'kysely';
import type { DB } from '@/lib/db/database.types';

export interface InventoryStockOpnameLogRow {
    id: Generated<number>;
    warehouse_id: number;
    warehouse_name: string;
    details: string | unknown;
    total_items: number;
    total_difference: number;
    status: Generated<'pending' | 'approved' | 'rejected'>;
    approval_reason: string | null;
    approved_by: string | null;
    approved_at: ColumnType<Date | null, string | null, string | null>;
    created_by: string;
    created_at: Generated<Date>;
    updated_at: Generated<Date>;
}

type StockOpnameDatabase = {
    'inventory.stock_opname_log': InventoryStockOpnameLogRow;
};

export interface StockOpnameLogInsert {
    warehouse_id: number;
    warehouse_name: string;
    details: Array<{
        material_code: string;
        material_name: string;
        qty_system: number;
        qty_opname: number;
        difference: number;
    }>;
    total_items: number;
    total_difference: number;
    created_by: string; // NIK
    status?: 'pending' | 'approved' | 'rejected';
}

export interface StockOpnameLog {
    id: number;
    warehouse_id: number;
    warehouse_name: string;
    details: Array<{
        material_code: string;
        material_name: string;
        qty_system: number;
        qty_opname: number;
        difference: number;
    }>;
    total_items: number;
    total_difference: number;
    status: 'pending' | 'approved' | 'rejected';
    approval_reason: string | null;
    approved_by: string | null;
    approved_at: Date | null;
    created_by: string;
    created_at: Date;
    updated_at: Date;
}

export interface StockOpnameFilters {
    warehouseIds?: number[];
    status?: 'pending' | 'approved' | 'rejected';
    search?: string;
    limit?: number;
    offset?: number;
}

export function createStockOpnameRepository(db: Kysely<DB>) {
    const typedDb = db as unknown as Kysely<StockOpnameDatabase>;

    return {
        async createLog(data: StockOpnameLogInsert): Promise<StockOpnameLog> {
            const res = await sql<{
                p_id: number;
                p_canonical_wh_name: string;
                p_final_status: 'pending' | 'approved';
                p_created_at: Date;
                p_updated_at: Date;
            }>`CALL inventory.sp_create_stock_opname(
                ${data.warehouse_id}::integer,
                ${data.warehouse_name}::varchar,
                ${JSON.stringify(data.details)}::jsonb,
                ${data.total_items}::integer,
                ${data.total_difference}::integer,
                ${data.created_by}::varchar,
                ${data.status ?? 'pending'}::varchar,
                null,
                null,
                null,
                null,
                null
            )`.execute(db);

            const row = res.rows[0];
            if (!row) {
                throw new Error('Gagal menyimpan stock opname melalui stored procedure.');
            }

            const finalStatus = row.p_final_status;
            const createdAt = new Date(row.p_created_at);
            return {
                id: Number(row.p_id),
                warehouse_id: data.warehouse_id,
                warehouse_name: row.p_canonical_wh_name,
                details: data.details,
                total_items: data.total_items,
                total_difference: data.total_difference,
                status: finalStatus,
                approval_reason: null,
                approved_by: finalStatus === 'approved' ? data.created_by : null,
                approved_at: finalStatus === 'approved' ? createdAt : null,
                created_by: data.created_by,
                created_at: createdAt,
                updated_at: new Date(row.p_updated_at),
            };
        },

        async getLogs(filters: StockOpnameFilters = {}): Promise<StockOpnameLog[]> {
            let query = typedDb
                .selectFrom('inventory.stock_opname_log')
                .selectAll()
                .orderBy('created_at', 'desc');

            if (filters.warehouseIds?.length) {
                query = query.where(
                    sql<boolean>`${sql.ref('warehouse_id')} = ANY(${filters.warehouseIds}::int[])`
                );
            }

            if (filters.status) {
                query = query.where('status', '=', filters.status);
            }

            if (filters.search?.trim()) {
                const term = `%${filters.search.trim()}%`;
                query = query.where((eb) =>
                    eb.or([eb('warehouse_name', 'ilike', term), eb('created_by', 'ilike', term)])
                );
            }

            const limit = filters.limit ?? 100;
            const offset = filters.offset ?? 0;

            const results = await query.limit(limit).offset(offset).execute();

            return results.map((row) => ({
                ...row,
                details: typeof row.details === 'string' ? JSON.parse(row.details) : row.details,
                created_at: new Date(row.created_at),
                updated_at: new Date(row.updated_at),
                approved_at: row.approved_at ? new Date(row.approved_at) : null,
            })) as StockOpnameLog[];
        },

        async getLogById(id: number): Promise<StockOpnameLog | null> {
            const result = await typedDb
                .selectFrom('inventory.stock_opname_log')
                .selectAll()
                .where('id', '=', id)
                .executeTakeFirst();

            if (!result) return null;

            return {
                ...result,
                details:
                    typeof result.details === 'string'
                        ? JSON.parse(result.details)
                        : result.details,
                created_at: new Date(result.created_at),
                updated_at: new Date(result.updated_at),
                approved_at: result.approved_at ? new Date(result.approved_at) : null,
            } as StockOpnameLog;
        },

        async approveLog(id: number, approvedBy: string): Promise<void> {
            await sql`CALL inventory.sp_approve_stock_opname(
                ${id}::integer,
                ${approvedBy}::varchar
            )`.execute(db);
        },

        async rejectLog(id: number, approvedBy: string, reason: string): Promise<void> {
            await sql`CALL inventory.sp_reject_stock_opname(
                ${id}::integer,
                ${approvedBy}::varchar,
                ${reason}::text
            )`.execute(db);
        },

        async countLogs(
            filters: Pick<StockOpnameFilters, 'warehouseIds' | 'status' | 'search'> = {}
        ): Promise<number> {
            let query = typedDb
                .selectFrom('inventory.stock_opname_log')
                .select((eb) => eb.fn.count<number>('id').as('count'));

            if (filters.warehouseIds?.length) {
                query = query.where(
                    sql<boolean>`${sql.ref('warehouse_id')} = ANY(${filters.warehouseIds}::int[])`
                );
            }

            if (filters.status) {
                query = query.where('status', '=', filters.status);
            }

            if (filters.search?.trim()) {
                const term = `%${filters.search.trim()}%`;
                query = query.where((eb) =>
                    eb.or([eb('warehouse_name', 'ilike', term), eb('created_by', 'ilike', term)])
                );
            }

            const result = await query.executeTakeFirst();
            return Number(result?.count ?? 0);
        },
    };
}
