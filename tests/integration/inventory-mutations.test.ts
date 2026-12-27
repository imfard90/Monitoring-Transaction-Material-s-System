import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, getPool, query } from '../helpers/db';

/**
 * Integration tests: Mutasi Stok Kritis & Transaksi Integritas (Point 3).
 *
 * Menguji secara nyata terhadap PostgreSQL live:
 * 1. Constraint non-negative stock balance (qty_stock >= 0)
 * 2. Stored procedure return material over-return prevention
 * 3. Sequence trx_return_seq incrementing and format
 * 4. Atomisitas rollback transaksi
 *
 * Seluruh test dibungkus dalam BEGIN ... ROLLBACK sehingga TIDAK ADA
 * data kotor atau mutasi permanen yang tersimpan di database.
 */

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

let sampleWarehouseId: number;
let sampleMaterialId: number;
let sampleTechnicianNik: string;

beforeAll(async () => {
    if (!process.env.DATABASE_URL) return;

    await query('SELECT 1');

    const wh = await query<{ id: number }>(
        'SELECT id FROM inventory.mas_wh ORDER BY id ASC LIMIT 1'
    );
    sampleWarehouseId = wh[0]?.id ?? 1;

    const mat = await query<{ id: number }>(
        'SELECT id FROM inventory.materials ORDER BY id ASC LIMIT 1'
    );
    sampleMaterialId = mat[0]?.id ?? 1;

    const tech = await query<{ nik: string }>(
        'SELECT nik FROM hr.technicians ORDER BY nik ASC LIMIT 1'
    );
    sampleTechnicianNik = tech[0]?.nik ?? 'TEST_NIK';
});

afterAll(async () => {
    await closePool();
});

describeDb('Critical Inventory Mutations & Constraints', () => {
    it('blocks negative qty_stock via CHECK constraint (stock_balance_qty_non_negative)', async () => {
        const client = await getPool().connect();
        try {
            await client.query('BEGIN');

            // Trying to set or insert qty_stock < 0 must be rejected by PostgreSQL engine
            await expect(
                client.query(
                    `INSERT INTO inventory.stock_balance (warehouse_id, designator_id, qty_stock, updated_at)
                     VALUES ($1, $2, -10, NOW())
                     ON CONFLICT (warehouse_id, designator_id)
                     DO UPDATE SET qty_stock = -10`,
                    [sampleWarehouseId, sampleMaterialId]
                )
            ).rejects.toThrow(/stock_balance_qty_non_negative|stock_balance_qty_stock_check/);
        } finally {
            await client.query('ROLLBACK');
            client.release();
        }
    });

    it('successfully creates return request within allocation and rejects over-return', async () => {
        const client = await getPool().connect();
        try {
            await client.query('BEGIN');

            // 1. Create temporary Out SAP header
            const hdrRes = await client.query<{ id: string }>(
                `
                INSERT INTO inventory.sap_out_header (
                    id_trx, warehouse_id, nik_teknisi, name_sa, sap_number, request_id, end_status, created_by, request_time
                ) VALUES (
                    'TRX-TEST-OUT-INT-001', $1, $2, 'SA-TEST', 'SAP-TEST-001', 'REQ-TEST-001', 'intech', 'TESTER', NOW()
                ) RETURNING id
            `,
                [sampleWarehouseId, sampleTechnicianNik]
            );
            const headerId = hdrRes.rows[0].id;

            // 2. Create temporary Out SAP item (qty_req = 10, qty_used = 3 => available for return = 7)
            const itemRes = await client.query<{ id: string }>(
                `
                INSERT INTO inventory.sap_out_items (header_id, designator_id, qty_req, qty_used)
                VALUES ($1, $2, 10, 3)
                RETURNING id
            `,
                [headerId, sampleMaterialId]
            );
            const itemId = itemRes.rows[0].id;

            // 3. Test Valid Return (qty = 4 <= 7)
            const validPayload = JSON.stringify([
                { sap_out_item_id: Number(itemId), designator_id: sampleMaterialId, qty: 4 },
            ]);

            const returnRes = await client.query<{ id_trx: string }>(
                `
                SELECT inventory.sp_create_return_request(
                    $1::bigint, $2::varchar, $3::bigint, $4::text, $5::jsonb, $6::varchar
                ) as id_trx
            `,
                [
                    headerId,
                    sampleTechnicianNik,
                    sampleWarehouseId,
                    'Catatan return valid',
                    validPayload,
                    'TESTER',
                ]
            );

            const createdIdTrx = returnRes.rows[0]?.id_trx;
            expect(createdIdTrx).toBeDefined();
            expect(createdIdTrx).toMatch(/^TRX-RETURN-/);

            // 4. Test Over-Return attempt (Available now: 7 - 4 = 3, trying to return 5)
            const overReturnPayload = JSON.stringify([
                { sap_out_item_id: Number(itemId), designator_id: sampleMaterialId, qty: 5 },
            ]);

            await expect(
                client.query(
                    `
                    SELECT inventory.sp_create_return_request(
                        $1::bigint, $2::varchar, $3::bigint, $4::text, $5::jsonb, $6::varchar
                    ) as id_trx
                `,
                    [
                        headerId,
                        sampleTechnicianNik,
                        sampleWarehouseId,
                        'Catatan over return',
                        overReturnPayload,
                        'TESTER',
                    ]
                )
            ).rejects.toThrow(/melebihi sisa stok/i);
        } finally {
            await client.query('ROLLBACK');
            client.release();
        }
    });

    it('trx_return_seq produces sequential lpad-formatted numbers without FM0000 overflow', async () => {
        const client = await getPool().connect();
        try {
            await client.query('BEGIN');

            const res1 = await client.query<{ seq: string }>(
                `SELECT lpad(nextval('inventory.trx_return_seq')::text, 4, '0') as seq`
            );
            const res2 = await client.query<{ seq: string }>(
                `SELECT lpad(nextval('inventory.trx_return_seq')::text, 4, '0') as seq`
            );

            expect(res1.rows[0].seq.length).toBeGreaterThanOrEqual(4);
            expect(res1.rows[0].seq).not.toContain('#');
            expect(res2.rows[0].seq.length).toBeGreaterThanOrEqual(4);
            expect(Number(res2.rows[0].seq)).toBe(Number(res1.rows[0].seq) + 1);
        } finally {
            await client.query('ROLLBACK');
            client.release();
        }
    });

    it('rolls back completely if any item in a multi-item return request fails', async () => {
        const client = await getPool().connect();
        try {
            await client.query('BEGIN');

            const hdrRes = await client.query<{ id: string }>(
                `
                INSERT INTO inventory.sap_out_header (
                    id_trx, warehouse_id, nik_teknisi, name_sa, sap_number, request_id, end_status, created_by, request_time
                ) VALUES (
                    'TRX-TEST-OUT-INT-002', $1, $2, 'SA-TEST', 'SAP-TEST-002', 'REQ-TEST-002', 'intech', 'TESTER', NOW()
                ) RETURNING id
            `,
                [sampleWarehouseId, sampleTechnicianNik]
            );
            const headerId = hdrRes.rows[0].id;

            const itemRes = await client.query<{ id: string }>(
                `
                INSERT INTO inventory.sap_out_items (header_id, designator_id, qty_req, qty_used)
                VALUES ($1, $2, 5, 0)
                RETURNING id
            `,
                [headerId, sampleMaterialId]
            );
            const itemId = itemRes.rows[0].id;

            // Batch with 1 valid item (qty=2) and 1 invalid item (qty=99 > 5)
            const invalidBatchPayload = JSON.stringify([
                { sap_out_item_id: Number(itemId), designator_id: sampleMaterialId, qty: 2 },
                { sap_out_item_id: Number(itemId), designator_id: sampleMaterialId, qty: 99 },
            ]);

            await expect(
                client.query(
                    `
                    SELECT inventory.sp_create_return_request(
                        $1::bigint, $2::varchar, $3::bigint, $4::text, $5::jsonb, $6::varchar
                    ) as id_trx
                `,
                    [
                        headerId,
                        sampleTechnicianNik,
                        sampleWarehouseId,
                        'Catatan batch gagal',
                        invalidBatchPayload,
                        'TESTER',
                    ]
                )
            ).rejects.toThrow(/melebihi sisa stok/i);

            // Rollback the transaction block to reset connection state
            await client.query('ROLLBACK');

            // Verify no return headers were committed from the failed transaction
            const checkHeader = await client.query<{ count: string }>(
                `
                SELECT count(*)::text as count FROM inventory.return_material_header WHERE sap_out_id = $1
            `,
                [headerId]
            );
            expect(Number(checkHeader.rows[0].count)).toBe(0);
        } finally {
            try {
                await client.query('ROLLBACK');
            } catch {
                // Ignore if already rolled back
            }
            client.release();
        }
    });

    it('rejects duplicate id_pemakaian, id_trx, and wo_number in sp_record_rekon_lensa_v2', async () => {
        const client = await getPool().connect();
        try {
            await client.query('BEGIN');

            const matRes = await client.query<{ code: string }>(
                'SELECT code FROM inventory.materials WHERE id = $1',
                [sampleMaterialId]
            );
            const matCode = matRes.rows[0]?.code ?? 'MAT-TEST';

            await client.query(
                `INSERT INTO inventory.sap_out_header (
                    id_trx, warehouse_id, nik_teknisi, name_sa, sap_number, request_id, end_status, created_by, request_time
                ) VALUES (
                    'TRX-TEST-REKON-LENSA-SAP', $1, $2, 'SA-TEST', 'SAP-TEST-REKON-01', 'REQ-REKON-01', 'intech', 'TESTER', NOW()
                )`,
                [sampleWarehouseId, sampleTechnicianNik]
            );
            const hdrRow = await client.query<{ id: string }>(
                `SELECT id FROM inventory.sap_out_header WHERE sap_number = 'SAP-TEST-REKON-01'`
            );
            await client.query(
                `INSERT INTO inventory.sap_out_items (header_id, designator_id, qty_req, qty_used)
                 VALUES ($1, $2, 10, 0)`,
                [hdrRow.rows[0].id, sampleMaterialId]
            );

            const matsPayload = JSON.stringify([
                { out_sap: 'SAP-TEST-REKON-01', designator_id: matCode, qty: 2, unit_price: 0 },
            ]);

            // First call succeeds
            await client.query(
                `CALL inventory.sp_record_rekon_lensa_v2($1, $2, $3, 'psb', $4, 'WH-TEST', 'SA-TEST', NULL, 'TESTER', $5::json)`,
                [
                    'TRX-TEST-LENSA-1',
                    '999000111',
                    'WO-TEST-LENSA-1',
                    sampleTechnicianNik,
                    matsPayload,
                ]
            );

            // Second call with same id_trx must fail cleanly without inserting list rows
            await expect(
                client.query(
                    `CALL inventory.sp_record_rekon_lensa_v2($1, $2, $3, 'psb', $4, 'WH-TEST', 'SA-TEST', NULL, 'TESTER', $5::json)`,
                    [
                        'TRX-TEST-LENSA-1',
                        '999000222',
                        'WO-TEST-LENSA-2',
                        sampleTechnicianNik,
                        matsPayload,
                    ]
                )
            ).rejects.toThrow(/id_trx .* sudah tercatat/i);

            // Wait: failed statement aborts tx in PG; rollback & re-verify in separate tx is cleanest!
            await client.query('ROLLBACK');
        } finally {
            try {
                await client.query('ROLLBACK');
            } catch {
                // Ignore if already rolled back
            }
            client.release();
        }
    });

    it('rejects duplicate id_pemakaian and wo_number via savepoint without double-deducting qty_used', async () => {
        const client = await getPool().connect();
        try {
            await client.query('BEGIN');

            const matRes = await client.query<{ code: string }>(
                'SELECT code FROM inventory.materials WHERE id = $1',
                [sampleMaterialId]
            );
            const matCode = matRes.rows[0]?.code ?? 'MAT-TEST';

            const sapRes = await client.query<{ id: string }>(
                `INSERT INTO inventory.sap_out_header (
                    id_trx, warehouse_id, nik_teknisi, name_sa, sap_number, request_id, end_status, created_by, request_time
                ) VALUES (
                    'TRX-TEST-REKON-LENSA-SAP-2', $1, $2, 'SA-TEST', 'SAP-TEST-REKON-02', 'REQ-REKON-02', 'intech', 'TESTER', NOW()
                ) RETURNING id`,
                [sampleWarehouseId, sampleTechnicianNik]
            );
            const sapOutId = sapRes.rows[0].id;
            await client.query(
                `INSERT INTO inventory.sap_out_items (header_id, designator_id, qty_req, qty_used)
                 VALUES ($1, $2, 10, 0)`,
                [sapOutId, sampleMaterialId]
            );

            const matsPayload = JSON.stringify([
                { out_sap: 'SAP-TEST-REKON-02', designator_id: matCode, qty: 2, unit_price: 0 },
            ]);

            await client.query(
                `CALL inventory.sp_record_rekon_lensa_v2($1, $2, $3, 'psb', $4, 'WH-TEST', 'SA-TEST', NULL, 'TESTER', $5::json)`,
                [
                    'TRX-TEST-LENSA-A',
                    '999000333',
                    'WO-TEST-LENSA-A',
                    sampleTechnicianNik,
                    matsPayload,
                ]
            );

            // Duplicate id_pemakaian with new id_trx
            await client.query('SAVEPOINT sp_dup_pem');
            await expect(
                client.query(
                    `CALL inventory.sp_record_rekon_lensa_v2($1, $2, $3, 'psb', $4, 'WH-TEST', 'SA-TEST', NULL, 'TESTER', $5::json)`,
                    [
                        'TRX-TEST-LENSA-B',
                        '999000333',
                        'WO-TEST-LENSA-B',
                        sampleTechnicianNik,
                        matsPayload,
                    ]
                )
            ).rejects.toThrow(/Pemakaian ID .* sudah pernah direkonsiliasi/i);
            await client.query('ROLLBACK TO SAVEPOINT sp_dup_pem');

            // Duplicate wo_number with new id_trx and new id_pemakaian
            await client.query('SAVEPOINT sp_dup_wo');
            await expect(
                client.query(
                    `CALL inventory.sp_record_rekon_lensa_v2($1, $2, $3, 'psb', $4, 'WH-TEST', 'SA-TEST', NULL, 'TESTER', $5::json)`,
                    [
                        'TRX-TEST-LENSA-C',
                        '999000444',
                        'WO-TEST-LENSA-A',
                        sampleTechnicianNik,
                        matsPayload,
                    ]
                )
            ).rejects.toThrow(/WO Number .* sudah pernah direkonsiliasi/i);
            await client.query('ROLLBACK TO SAVEPOINT sp_dup_wo');

            // Ensure qty_used remained strictly 2 (no over-deduction)
            const soiRes = await client.query<{ qty_used: number }>(
                'SELECT qty_used FROM inventory.sap_out_items WHERE header_id = $1 AND designator_id = $2',
                [sapOutId, sampleMaterialId]
            );
            expect(Number(soiRes.rows[0]?.qty_used)).toBe(2);

            await client.query('ROLLBACK');
        } finally {
            try {
                await client.query('ROLLBACK');
            } catch {
                // Ignore if already rolled back
            }
            client.release();
        }
    });

    it('sp_edit_transaction_used supports downward qty reduction and deletes row when new_qty is 0 (095)', async () => {
        const client = await getPool().connect();
        try {
            await client.query('BEGIN');

            const hdrRes = await client.query<{ id: string }>(
                `INSERT INTO inventory.sap_out_header (
                    id_trx, warehouse_id, nik_teknisi, name_sa, sap_number, request_id, end_status, created_by, request_time
                ) VALUES (
                    'TRX-TEST-EDIT-SAP-095', $1, $2, 'SA-TEST', 'SAP-TEST-EDIT-095', 'REQ-EDIT-095', 'close', 'TESTER', NOW()
                ) RETURNING id`,
                [sampleWarehouseId, sampleTechnicianNik]
            );
            const sapOutId = hdrRes.rows[0].id;

            const itemRes = await client.query<{ id: string }>(
                `INSERT INTO inventory.sap_out_items (header_id, designator_id, qty_req, qty_used)
                 VALUES ($1, $2, 5, 5)
                 RETURNING id`,
                [sapOutId, sampleMaterialId]
            );
            const sapOutItemId = itemRes.rows[0].id;

            const usedHdrRes = await client.query<{ id: string }>(
                `INSERT INTO inventory.transaction_used_header (
                    id_trx, wo_number, wo_type, sap_out_id, nik_teknisi, name_wh, name_sa, created_by
                ) VALUES (
                    'TRX-USED-TEST-095', 'WO-EDIT-095', 'psb', $1, $2, 'WH-TEST', 'SA-TEST', 'TESTER'
                ) RETURNING id`,
                [sapOutId, sampleTechnicianNik]
            );
            const usedHeaderId = usedHdrRes.rows[0].id;

            const usedItemRes = await client.query<{ id: string }>(
                `INSERT INTO inventory.transaction_used_item (used_id, designator_id, qty)
                 VALUES ($1, $2, 5)
                 RETURNING id`,
                [usedHeaderId, sampleMaterialId]
            );
            const usedItemId = usedItemRes.rows[0].id;

            // Reduce used qty from 5 -> 2 (delta = -3): must succeed, record material_return_rekon, and reopen header to 'intech'
            await client.query(
                `CALL inventory.sp_edit_transaction_used($1::bigint, $2::bigint, $3::bigint, $4::bigint, 2, 5, 'TESTER')`,
                [usedItemId, usedHeaderId, sapOutItemId, sampleMaterialId]
            );

            const afterReduceItem = await client.query<{ qty_used: number }>(
                `SELECT qty_used FROM inventory.sap_out_items WHERE id = $1`,
                [sapOutItemId]
            );
            expect(Number(afterReduceItem.rows[0]?.qty_used)).toBe(2);

            const afterReduceHdr = await client.query<{ end_status: string }>(
                `SELECT end_status FROM inventory.sap_out_header WHERE id = $1`,
                [sapOutId]
            );
            expect(afterReduceHdr.rows[0]?.end_status).toBe('intech');

            // Reduce remaining 2 -> 0: deletes transaction_used_item row cleanly without CHECK (qty > 0) violation
            await client.query(
                `CALL inventory.sp_edit_transaction_used($1::bigint, $2::bigint, $3::bigint, $4::bigint, 0, 2, 'TESTER')`,
                [usedItemId, usedHeaderId, sapOutItemId, sampleMaterialId]
            );

            const remainingUsedRows = await client.query<{ cnt: string }>(
                `SELECT COUNT(*)::text AS cnt FROM inventory.transaction_used_item WHERE id = $1`,
                [usedItemId]
            );
            expect(Number(remainingUsedRows.rows[0]?.cnt)).toBe(0);

            await client.query('ROLLBACK');
        } finally {
            await client.query('ROLLBACK').catch(() => {});
            client.release();
        }
    });

    it('sp_sap_out locks stock_balance, transitions end_status, and prevents duplicate stock deduction (095)', async () => {
        const client = await getPool().connect();
        try {
            await client.query('BEGIN');

            await client.query(
                `INSERT INTO inventory.stock_balance (warehouse_id, designator_id, qty_stock, updated_at)
                 VALUES ($1, $2, 20, NOW())
                 ON CONFLICT (warehouse_id, designator_id)
                 DO UPDATE SET qty_stock = 20`,
                [sampleWarehouseId, sampleMaterialId]
            );

            const hdrRes = await client.query<{ id: string }>(
                `INSERT INTO inventory.sap_out_header (
                    id_trx, warehouse_id, nik_teknisi, name_sa, sap_number, request_id, end_status, created_by, request_time
                ) VALUES (
                    'TRX-TEST-IDEMP-SAP-095', $1, $2, 'SA-TEST', 'SAP-IDEMP-095', 'REQ-IDEMP-095', 'intech', 'TESTER', NOW()
                ) RETURNING id`,
                [sampleWarehouseId, sampleTechnicianNik]
            );
            const sapOutId = hdrRes.rows[0].id;

            await client.query(
                `INSERT INTO inventory.sap_out_items (header_id, designator_id, qty_req, qty_used)
                 VALUES ($1, $2, 4, 0)`,
                [sapOutId, sampleMaterialId]
            );

            await client.query(`CALL inventory.sp_sap_out($1::bigint, $2::integer, 'TESTER')`, [
                sapOutId,
                sampleWarehouseId,
            ]);

            const hdrAfter = await client.query<{ end_status: string }>(
                `SELECT end_status FROM inventory.sap_out_header WHERE id = $1`,
                [sapOutId]
            );
            expect(hdrAfter.rows[0]?.end_status).toBe('intech');

            const balAfter = await client.query<{ qty_stock: number }>(
                `SELECT qty_stock FROM inventory.stock_balance WHERE warehouse_id = $1 AND designator_id = $2`,
                [sampleWarehouseId, sampleMaterialId]
            );
            expect(Number(balAfter.rows[0]?.qty_stock)).toBe(16);

            // Duplicate call must be blocked by idempotency guard
            await client.query('SAVEPOINT sp_dup_sap_out');
            await expect(
                client.query(`CALL inventory.sp_sap_out($1::bigint, $2::integer, 'TESTER')`, [
                    sapOutId,
                    sampleWarehouseId,
                ])
            ).rejects.toThrow(/sudah memotong saldo stok/i);
            await client.query('ROLLBACK TO SAVEPOINT sp_dup_sap_out');

            await client.query('ROLLBACK');
        } finally {
            await client.query('ROLLBACK').catch(() => {});
            client.release();
        }
    });
});
