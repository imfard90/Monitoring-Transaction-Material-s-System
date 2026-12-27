-- ============================================================================
-- Migration 095: Tahap 1 — P0 SP Atomicity, Sequence Uncapping, & Dead NTE Cleanup
--
-- Scope:
--   1. Widen 4 transaction sequences (trx_used_lensa_seq, trx_out_seq, trx_return_seq,
--      trx_used_seq) from 9999 cap to BIGINT max and replace FM0000 formatting with
--      overflow-safe lpad(..., 4, '0') in SPs (prevents '####' collision at >= 10000).
--   2. Drop broken/legacy manual NTE procedures, functions, sequence, and empty
--      log_transaction_nte_backup table (replaced by SCMT NTE ELT in Migration 086).
--   3. Drop unused legacy inventory SPs (sp_process_transaction_used, sp_record_material_used_lensa).
--   4. Harden core inventory SPs:
--      - sp_sap_out: FOR UPDATE locks, idempotency guard, deterministic item lock order,
--        status transition inside SP, RETURNING qty_stock.
--      - sp_create_out_sap: overflow-safe lpad sequence, deterministic stock lock order,
--        integer qty_req check, NUMERIC(12,2) unit_price cast.
--      - sp_edit_transaction_used: fix negative v_diff reduction crash, integer qty validation,
--        delete item row when new_qty = 0 (respecting CHECK (qty > 0)), atomic stock_movement.
--      - sp_close_inout_tag & sp_update_inout_tag: header FOR UPDATE, idempotency guard,
--        deterministic warehouse lock order, RETURNING qty_stock, safe 0-accept skip.
--      - sp_create_inout_tag: NUMERIC(12,2) cost cast.
--      - sp_adjustment, sp_opening_balance, sp_receive_material: RETURNING qty_stock,
--        non-negative guard in sp_opening_balance, FOR UPDATE in sp_adjustment.
--      - sp_create_return_request, sp_insert_return_item, sp_record_rekon_lensa_v2,
--        sp_submit_rekon_intech: strict integer qty validation, FOR UPDATE on sap_out_header,
--        NUMERIC(12,2) nominal casts, overflow-safe lpad sequence.
--   5. Create atomic SPs eliminating TS direct mutations:
--      - inventory.sp_create_stock_opname, sp_approve_stock_opname, sp_reject_stock_opname
--      - inventory.sp_delete_rejected_wo_lensa
--   6. Reconcile 8 historical drifted sap_out_header statuses, align *_archive schemas
--      (warehouse_id, qty_req, PRIMARY KEY) + update sp_archive_old_inventory_records,
--      and pin search_path on cron-invoked procedures.
--
-- Rollback notes:
--   Forward-only recommended. Sequence bounds and SP definitions can be restored
--   from migrations 021, 040, 044, 047, 058, 059, 066, 088, 090 if required.
-- ============================================================================

-- ============================================================================
-- 1. Uncap Transaction Sequences (Remove 9999 Hard Ceiling)
-- ============================================================================
ALTER SEQUENCE IF EXISTS inventory.trx_used_lensa_seq NO MAXVALUE;
ALTER SEQUENCE IF EXISTS inventory.trx_out_seq NO MAXVALUE;
ALTER SEQUENCE IF EXISTS inventory.trx_return_seq NO MAXVALUE;
ALTER SEQUENCE IF EXISTS inventory.trx_used_seq NO MAXVALUE;

-- ============================================================================
-- 2. Cleanup Legacy Broken NTE Procedures, Functions, Sequence, & Backup Table
-- ============================================================================
DROP PROCEDURE IF EXISTS nte_inventory.sp_create_tag_nte(character varying, character varying, jsonb, character varying);
DROP PROCEDURE IF EXISTS nte_inventory.sp_approve_nte_tag(character varying, character varying, integer);
DROP PROCEDURE IF EXISTS nte_inventory.sp_reject_nte_tag(character varying, character varying, integer, text);
DROP PROCEDURE IF EXISTS nte_inventory.sp_return_nte(character varying, character varying, jsonb, character varying);
DROP PROCEDURE IF EXISTS nte_inventory.sp_set_install_nte(character varying, character varying, jsonb, character varying);
DROP FUNCTION IF EXISTS nte_inventory.validate_sn_scope(jsonb, character varying, boolean, bigint[]);
DROP FUNCTION IF EXISTS nte_inventory.get_next_trx_id(character varying);
DROP SEQUENCE IF EXISTS nte_inventory.trx_nte_seq;
DROP TABLE IF EXISTS nte_inventory.log_transaction_nte_backup;

-- ============================================================================
-- 3. Drop Unused Legacy Inventory SPs
-- ============================================================================
DROP PROCEDURE IF EXISTS inventory.sp_process_transaction_used(bigint, bigint, bigint, numeric, text, character varying);
DROP PROCEDURE IF EXISTS inventory.sp_record_material_used_lensa(
    character varying, bigint, character varying, character varying, character varying,
    character varying, character varying, bigint, bigint, numeric, text, character varying
);

-- ============================================================================
-- 4. Atomic Stored Procedures (Strict Integer Qty, NUMERIC(12,2) Nominal, Locks)
-- ============================================================================

-- 4.1 inventory.sp_sap_out
CREATE OR REPLACE PROCEDURE inventory.sp_sap_out(
    IN p_header_id bigint,
    IN p_warehouse_id integer,
    IN p_created_by character varying DEFAULT NULL::character varying
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_item          RECORD;
    v_current_stock INTEGER;
    v_qty_after     INTEGER;
    v_id_trx        VARCHAR(50);
    v_end_status    VARCHAR(10);
BEGIN
    -- Lock header atomically & validate state
    SELECT id_trx, end_status
    INTO v_id_trx, v_end_status
    FROM inventory.sap_out_header
    WHERE id = p_header_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'sap_out_header id=% tidak ditemukan.', p_header_id;
    END IF;

    IF v_end_status IN ('close', 'cancel') THEN
        RAISE EXCEPTION 'Transaksi Out SAP % berstatus % dan tidak dapat diproses ulang.', v_id_trx, v_end_status;
    END IF;

    -- Idempotency guard: prevent double stock deduction on repeated calls
    IF EXISTS (
        SELECT 1
        FROM inventory.stock_movement
        WHERE reference_trx = v_id_trx
          AND movement_type = 'sap_out'
    ) THEN
        RAISE EXCEPTION 'SAP Out % sudah memotong saldo stok sebelumnya.', v_id_trx;
    END IF;

    -- Update warehouse_id and end_status atomically inside SP
    UPDATE inventory.sap_out_header
    SET warehouse_id = p_warehouse_id,
        end_status = 'intech'
    WHERE id = p_header_id;

    -- Process items in deterministic designator_id order to prevent lock-order deadlocks
    FOR v_item IN
        SELECT id, designator_id, qty_req
        FROM inventory.sap_out_items
        WHERE header_id = p_header_id
        ORDER BY designator_id ASC, id ASC
        FOR UPDATE
    LOOP
        IF COALESCE(v_item.qty_req, 0) <= 0 THEN
            RAISE EXCEPTION 'qty_req tidak valid untuk item Out SAP % (designator_id=%).', p_header_id, v_item.designator_id;
        END IF;

        SELECT qty_stock INTO v_current_stock
        FROM inventory.stock_balance
        WHERE warehouse_id = p_warehouse_id
          AND designator_id = v_item.designator_id
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Stok tidak tersedia: warehouse=%, designator=%',
                p_warehouse_id, v_item.designator_id;
        END IF;

        IF v_current_stock < v_item.qty_req THEN
            RAISE EXCEPTION 'Stok tidak mencukupi: warehouse=%, designator=%, tersedia=%, diminta=%',
                p_warehouse_id, v_item.designator_id, v_current_stock, v_item.qty_req;
        END IF;

        UPDATE inventory.stock_balance
        SET qty_stock = qty_stock - v_item.qty_req,
            updated_at = NOW()
        WHERE warehouse_id = p_warehouse_id
          AND designator_id = v_item.designator_id
        RETURNING qty_stock INTO v_qty_after;

        INSERT INTO inventory.stock_movement
            (warehouse_id, designator_id, movement_type, qty_delta, qty_after, reference_trx, created_by)
        VALUES
            (p_warehouse_id, v_item.designator_id, 'sap_out', -v_item.qty_req, v_qty_after, v_id_trx, p_created_by);
    END LOOP;
END;
$procedure$;

-- 4.2 inventory.sp_create_out_sap
CREATE OR REPLACE PROCEDURE inventory.sp_create_out_sap(
    IN p_warehouse_id integer,
    IN p_nik_teknisi character varying,
    IN p_name_sa character varying,
    IN p_id_reservasi character varying,
    IN p_sap_number character varying,
    IN p_request_id character varying,
    IN p_created_by character varying,
    IN p_items jsonb,
    OUT p_header_id bigint,
    OUT p_id_trx character varying
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_intls              VARCHAR;
    v_yymm               VARCHAR;
    v_seq                VARCHAR;
    v_item               RECORD;
    v_qty_req_int        INTEGER;
    v_unit_price_num     NUMERIC(12,2);
    v_current_stock      INTEGER;
    v_clean_sap_number   VARCHAR;
    v_clean_request_id   VARCHAR;
    v_clean_id_reservasi VARCHAR;
    v_clean_name_sa      VARCHAR;
BEGIN
    v_clean_sap_number   := NULLIF(TRIM(p_sap_number), '');
    v_clean_request_id   := TRIM(p_request_id);
    v_clean_id_reservasi := NULLIF(TRIM(p_id_reservasi), '');
    v_clean_name_sa      := TRIM(p_name_sa);

    -- 1. Validate Warehouse & fetch initials
    SELECT intls INTO v_intls
    FROM inventory.mas_wh
    WHERE id = p_warehouse_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Warehouse id % tidak ditemukan', p_warehouse_id;
    END IF;

    IF v_intls IS NULL OR v_intls = '' THEN
        v_intls := 'UNKNOWN';
    END IF;

    -- 2. Generate YYMM (WIB) and overflow-safe sequence
    v_yymm := to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Jakarta', 'YYMM');
    v_seq := lpad(nextval('inventory.trx_out_seq')::text, 4, '0');

    -- 3. Construct ID Trx: TRX-OUT-{intls}-{nik_teknisi}-{yymm}{seq}
    p_id_trx := 'TRX-OUT-' || v_intls || '-' || TRIM(p_nik_teknisi) || '-' || v_yymm || v_seq;

    IF EXISTS (SELECT 1 FROM inventory.sap_out_header WHERE id_trx = p_id_trx) THEN
        RAISE EXCEPTION 'id_trx % sudah ada di sap_out_header', p_id_trx;
    END IF;

    -- 4. Insert Header
    INSERT INTO inventory.sap_out_header (
        id_trx,
        nik_teknisi,
        name_sa,
        warehouse_id,
        id_reservasi,
        sap_number,
        request_id,
        end_status,
        created_by,
        request_time,
        sap_time
    ) VALUES (
        p_id_trx,
        TRIM(p_nik_teknisi),
        v_clean_name_sa,
        p_warehouse_id,
        v_clean_id_reservasi,
        v_clean_sap_number,
        v_clean_request_id,
        'intech',
        p_created_by,
        NOW(),
        NOW()
    ) RETURNING id INTO p_header_id;

    -- 5. Process items in deterministic designator_id order with strict integer & NUMERIC(12,2) guards
    IF p_items IS NOT NULL AND jsonb_array_length(p_items) > 0 THEN
        FOR v_item IN
            SELECT designator_id, qty_req, unit_price
            FROM jsonb_to_recordset(p_items) AS (
                designator_id INTEGER,
                qty_req NUMERIC,
                unit_price NUMERIC
            )
            ORDER BY designator_id ASC
        LOOP
            IF v_item.designator_id IS NULL OR v_item.designator_id <= 0 THEN
                RAISE EXCEPTION 'Material tidak valid pada Out SAP.';
            END IF;

            IF v_item.qty_req IS NULL OR v_item.qty_req <= 0 OR v_item.qty_req <> trunc(v_item.qty_req) THEN
                RAISE EXCEPTION 'Kuantitas Out SAP untuk designator_id % harus bilangan bulat > 0.', v_item.designator_id;
            END IF;

            v_qty_req_int := v_item.qty_req::integer;
            v_unit_price_num := COALESCE(v_item.unit_price, 0)::NUMERIC(12,2);

            IF v_unit_price_num < 0 THEN
                RAISE EXCEPTION 'Harga satuan tidak boleh negatif untuk designator_id %.', v_item.designator_id;
            END IF;

            SELECT qty_stock INTO v_current_stock
            FROM inventory.stock_balance
            WHERE warehouse_id = p_warehouse_id
              AND designator_id = v_item.designator_id
            FOR UPDATE;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'Stok tidak ditemukan di warehouse % untuk designator %',
                    p_warehouse_id, v_item.designator_id;
            END IF;

            IF v_current_stock < v_qty_req_int THEN
                RAISE EXCEPTION 'Stok tidak mencukupi untuk material % di warehouse %: tersedia %, diminta %',
                    v_item.designator_id, p_warehouse_id, v_current_stock, v_qty_req_int;
            END IF;

            INSERT INTO inventory.sap_out_items (
                header_id,
                designator_id,
                qty_req,
                qty_used,
                unit_price,
                created_at
            ) VALUES (
                p_header_id,
                v_item.designator_id,
                v_qty_req_int,
                0,
                v_unit_price_num,
                NOW()
            );
        END LOOP;
    END IF;

    -- 6. Deduct stock & record movement atomically
    CALL inventory.sp_sap_out(p_header_id, p_warehouse_id, p_created_by);

    -- 7. Auto-link out_lensa_ref_header
    UPDATE inventory.out_lensa_ref_header
    SET sap_out_check = TRUE
    WHERE (
        (v_clean_sap_number IS NOT NULL AND TRIM(gi_number) = v_clean_sap_number)
        OR
        (v_clean_request_id <> '' AND TRIM(reservation_id) = v_clean_request_id)
    )
    AND (sap_out_check IS FALSE OR sap_out_check IS NULL);
END;
$procedure$;

-- 4.3 inventory.sp_edit_transaction_used (Supports both + and - qty adjustments & qty=0 deletion)
CREATE OR REPLACE PROCEDURE inventory.sp_edit_transaction_used(
    IN p_used_item_id bigint,
    IN p_used_header_id bigint,
    IN p_sap_out_item_id bigint,
    IN p_designator_id bigint,
    IN p_new_qty numeric,
    IN p_old_qty numeric,
    IN p_created_by character varying
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_new_qty_int INTEGER;
    v_old_qty_int INTEGER;
    v_diff        INTEGER;
    v_qty_req     INTEGER;
    v_qty_used    INTEGER;
    v_header_id   BIGINT;
    v_warehouse_id INT;
    v_id_trx      VARCHAR;
    v_all_closed  BOOLEAN;
BEGIN
    IF p_new_qty IS NULL OR p_old_qty IS NULL
       OR p_new_qty < 0 OR p_old_qty < 0
       OR p_new_qty <> trunc(p_new_qty) OR p_old_qty <> trunc(p_old_qty) THEN
        RAISE EXCEPTION 'Kuantitas edit rekon harus bilangan bulat non-negatif.';
    END IF;

    v_new_qty_int := p_new_qty::integer;
    v_old_qty_int := p_old_qty::integer;
    v_diff := v_new_qty_int - v_old_qty_int;

    IF v_diff = 0 THEN
        RETURN;
    END IF;

    -- 1. Lock sap_out_items row
    SELECT qty_req, COALESCE(qty_used, 0), header_id
    INTO v_qty_req, v_qty_used, v_header_id
    FROM inventory.sap_out_items
    WHERE id = p_sap_out_item_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Item SAP Out tidak ditemukan.';
    END IF;

    IF v_qty_used + v_diff > v_qty_req THEN
        RAISE EXCEPTION 'QTY Used melebihi QTY Request. Tersisa %', (v_qty_req - v_qty_used);
    END IF;

    IF v_qty_used + v_diff < 0 THEN
        RAISE EXCEPTION 'QTY Used tidak boleh menjadi negatif (saat ini: %, delta: %).', v_qty_used, v_diff;
    END IF;

    -- 2. Fetch warehouse & id_trx and lock sap_out_header
    SELECT sap.warehouse_id, used.id_trx
    INTO v_warehouse_id, v_id_trx
    FROM inventory.transaction_used_header used
    JOIN inventory.sap_out_header sap ON sap.id = used.sap_out_id
    WHERE used.id = p_used_header_id
    FOR UPDATE OF sap;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Header transaksi rekon id=% tidak ditemukan.', p_used_header_id;
    END IF;

    -- 3. Update, delete (when 0), or insert transaction_used_item (respects CHECK (qty > 0))
    IF p_used_item_id IS NOT NULL THEN
        IF v_new_qty_int = 0 THEN
            DELETE FROM inventory.transaction_used_item
            WHERE id = p_used_item_id
              AND used_id = p_used_header_id;
        ELSE
            UPDATE inventory.transaction_used_item
            SET qty = v_new_qty_int
            WHERE id = p_used_item_id
              AND used_id = p_used_header_id;
        END IF;
    ELSE
        IF v_new_qty_int > 0 THEN
            INSERT INTO inventory.transaction_used_item (used_id, designator_id, qty)
            VALUES (p_used_header_id, p_designator_id::integer, v_new_qty_int);
        END IF;
    END IF;

    -- 4. Update sap_out_items.qty_used atomically
    UPDATE inventory.sap_out_items
    SET qty_used = COALESCE(qty_used, 0) + v_diff
    WHERE id = p_sap_out_item_id;

    -- 5. Audit movement (handles both positive consumption and negative reduction)
    IF v_diff > 0 THEN
        CALL inventory.sp_record_material_used(
            v_warehouse_id,
            p_designator_id::integer,
            v_diff,
            v_id_trx,
            'Edit Rekon Qty (+)',
            p_created_by
        );
    ELSE
        INSERT INTO inventory.stock_movement (
            warehouse_id, designator_id, movement_type, qty_delta, qty_after, reference_trx, notes, created_by
        ) VALUES (
            v_warehouse_id,
            p_designator_id::integer,
            'material_return_rekon',
            ABS(v_diff),
            0,
            LEFT(v_id_trx, 200),
            'Edit Rekon Qty (-)',
            p_created_by
        );
    END IF;

    -- 6. Auto-sync end_status on sap_out_header
    SELECT bool_and(qty_req = COALESCE(qty_used, 0)) INTO v_all_closed
    FROM inventory.sap_out_items
    WHERE header_id = v_header_id;

    UPDATE inventory.sap_out_header
    SET end_status = CASE WHEN v_all_closed THEN 'close' ELSE 'intech' END
    WHERE id = v_header_id;
END;
$procedure$;

-- 4.4 inventory.sp_close_inout_tag
CREATE OR REPLACE PROCEDURE inventory.sp_close_inout_tag(
    IN p_header_id bigint,
    IN p_created_by character varying DEFAULT NULL::character varying
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_from_wh_id    INTEGER;
    v_to_wh_id      INTEGER;
    v_id_trx        VARCHAR(50);
    v_end_status    VARCHAR(30);
    v_item          RECORD;
    v_current_stock INTEGER;
    v_qty_after     INTEGER;
    v_from_check    BOOLEAN;
    v_to_check      BOOLEAN;
BEGIN
    SELECT from_wh_id, to_wh_id, id_trx, end_status::text
    INTO v_from_wh_id, v_to_wh_id, v_id_trx, v_end_status
    FROM inventory.inout_tag_header
    WHERE id = p_header_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'inout_tag_header id=% tidak ditemukan', p_header_id;
    END IF;

    IF v_end_status <> 'closed' THEN
        RAISE EXCEPTION 'inout_tag_header id=% harus berstatus closed sebelum mutasi saldo.', p_header_id;
    END IF;

    -- Idempotency guard against duplicate close calls
    IF EXISTS (
        SELECT 1
        FROM inventory.stock_movement
        WHERE reference_trx = v_id_trx
          AND movement_type IN ('transfer_out', 'transfer_in')
    ) THEN
        RAISE EXCEPTION 'TAG % sudah memproses mutasi stok transfer sebelumnya.', v_id_trx;
    END IF;

    IF v_from_wh_id IS NOT NULL THEN
        SELECT check_stock INTO v_from_check
        FROM inventory.mas_wh
        WHERE id = v_from_wh_id;
    ELSE
        v_from_check := false;
    END IF;

    IF v_to_wh_id IS NOT NULL THEN
        SELECT check_stock INTO v_to_check
        FROM inventory.mas_wh
        WHERE id = v_to_wh_id;
    ELSE
        v_to_check := false;
    END IF;

    FOR v_item IN
        SELECT designator_id, qty
        FROM inventory.inout_tag_items
        WHERE header_id = p_header_id
          AND action = 'accept'
        ORDER BY designator_id ASC, id ASC
    LOOP
        -- Deterministic lock order on stock_balance across both warehouses when applicable
        IF v_from_wh_id IS NOT NULL AND v_to_wh_id IS NOT NULL THEN
            PERFORM 1
            FROM inventory.stock_balance
            WHERE warehouse_id IN (v_from_wh_id, v_to_wh_id)
              AND designator_id = v_item.designator_id
            ORDER BY warehouse_id ASC
            FOR UPDATE;
        ELSIF v_from_wh_id IS NOT NULL THEN
            PERFORM 1
            FROM inventory.stock_balance
            WHERE warehouse_id = v_from_wh_id
              AND designator_id = v_item.designator_id
            FOR UPDATE;
        END IF;

        IF v_from_wh_id IS NOT NULL THEN
            IF COALESCE(v_from_check, false) THEN
                SELECT qty_stock INTO v_current_stock
                FROM inventory.stock_balance
                WHERE warehouse_id = v_from_wh_id
                  AND designator_id = v_item.designator_id;

                IF NOT FOUND THEN
                    RAISE EXCEPTION 'Material ID % tidak ditemukan atau stok kosong di gudang asal.', v_item.designator_id;
                END IF;

                IF v_current_stock < v_item.qty THEN
                    RAISE EXCEPTION 'Stok material ID % tidak mencukupi di gudang asal (tersedia %, diminta %).',
                        v_item.designator_id, v_current_stock, v_item.qty;
                END IF;

                UPDATE inventory.stock_balance
                SET qty_stock = qty_stock - v_item.qty,
                    updated_at = NOW()
                WHERE warehouse_id = v_from_wh_id
                  AND designator_id = v_item.designator_id
                RETURNING qty_stock INTO v_qty_after;

                INSERT INTO inventory.stock_movement
                    (warehouse_id, designator_id, movement_type, qty_delta, qty_after, reference_trx, created_by)
                VALUES
                    (v_from_wh_id, v_item.designator_id, 'transfer_out', -v_item.qty, v_qty_after, v_id_trx, p_created_by);
            ELSE
                INSERT INTO inventory.stock_movement
                    (warehouse_id, designator_id, movement_type, qty_delta, qty_after, reference_trx, notes, created_by)
                VALUES
                    (v_from_wh_id, v_item.designator_id, 'transfer_out', -v_item.qty, 0, v_id_trx,
                     'External WH - balance not tracked', p_created_by);
            END IF;
        END IF;

        IF v_to_wh_id IS NOT NULL THEN
            IF COALESCE(v_to_check, false) THEN
                INSERT INTO inventory.stock_balance (warehouse_id, designator_id, qty_stock, updated_at)
                VALUES (v_to_wh_id, v_item.designator_id, v_item.qty, NOW())
                ON CONFLICT (warehouse_id, designator_id)
                DO UPDATE SET
                    qty_stock = inventory.stock_balance.qty_stock + v_item.qty,
                    updated_at = NOW()
                RETURNING qty_stock INTO v_qty_after;

                INSERT INTO inventory.stock_movement
                    (warehouse_id, designator_id, movement_type, qty_delta, qty_after, reference_trx, created_by)
                VALUES
                    (v_to_wh_id, v_item.designator_id, 'transfer_in', v_item.qty, v_qty_after, v_id_trx, p_created_by);
            ELSE
                INSERT INTO inventory.stock_movement
                    (warehouse_id, designator_id, movement_type, qty_delta, qty_after, reference_trx, notes, created_by)
                VALUES
                    (v_to_wh_id, v_item.designator_id, 'transfer_in', v_item.qty, 0, v_id_trx,
                     'External WH - balance not tracked', p_created_by);
            END IF;
        END IF;
    END LOOP;
END;
$procedure$;

-- 4.5 inventory.sp_create_inout_tag (enforce NUMERIC(12,2) cost & integer qty)
CREATE OR REPLACE PROCEDURE inventory.sp_create_inout_tag(
    IN p_from_wh_id bigint,
    IN p_to_wh_id bigint,
    IN p_request_id character varying,
    IN p_vendor_name character varying,
    IN p_cost numeric,
    IN p_items_json jsonb,
    OUT p_id_trx character varying,
    IN p_created_by character varying DEFAULT NULL::character varying
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_header_id     bigint;
    v_item          jsonb;
    v_origin_code   varchar;
    v_dest_code     varchar;
    v_yymm          varchar;
    v_seq           varchar;
    v_clean_creator varchar;
    v_clean_vendor  varchar;
    v_clean_req_id  varchar;
    v_item_qty_num  numeric;
    v_item_qty      int;
    v_designator_id bigint;
    v_cost_num      numeric(12,2);
BEGIN
    v_clean_creator := NULLIF(TRIM(p_created_by), '');
    v_clean_vendor := NULLIF(TRIM(p_vendor_name), '');
    v_clean_req_id := NULLIF(TRIM(p_request_id), '');
    v_cost_num := COALESCE(p_cost, 0)::NUMERIC(12,2);

    IF v_cost_num < 0 THEN
        RAISE EXCEPTION 'Biaya tidak boleh negatif.';
    END IF;

    IF p_from_wh_id IS NOT NULL AND p_to_wh_id IS NOT NULL AND p_from_wh_id = p_to_wh_id THEN
        RAISE EXCEPTION 'Gudang asal dan gudang tujuan tidak boleh sama.';
    END IF;

    IF p_items_json IS NULL
       OR jsonb_typeof(p_items_json) <> 'array'
       OR jsonb_array_length(p_items_json) = 0 THEN
        RAISE EXCEPTION 'Minimal satu material harus ditambahkan.';
    END IF;

    IF p_from_wh_id IS NULL THEN
        v_origin_code := 'VNDR';
    ELSE
        SELECT intls INTO v_origin_code
        FROM inventory.mas_wh
        WHERE id = p_from_wh_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Gudang asal id=% tidak ditemukan.', p_from_wh_id;
        END IF;
    END IF;

    IF p_to_wh_id IS NULL THEN
        v_dest_code := 'VNDR';
    ELSE
        SELECT intls INTO v_dest_code
        FROM inventory.mas_wh
        WHERE id = p_to_wh_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Gudang tujuan id=% tidak ditemukan.', p_to_wh_id;
        END IF;
    END IF;

    v_yymm := to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Jakarta', 'YYMM');
    v_seq := lpad(nextval('inventory.inout_tag_seq')::text, 4, '0');

    p_id_trx := 'TRX-TAG-' || COALESCE(v_origin_code, 'WH') || '-' || COALESCE(v_dest_code, 'WH') || '-' || v_yymm || v_seq;

    INSERT INTO inventory.inout_tag_header (
        id_trx, from_wh_id, to_wh_id, request_id, end_status, created_by
    ) VALUES (
        p_id_trx, p_from_wh_id, p_to_wh_id, v_clean_req_id, 'requested', COALESCE(v_clean_creator, v_clean_vendor)
    ) RETURNING id INTO v_header_id;

    IF v_clean_vendor IS NOT NULL THEN
        INSERT INTO inventory.vendor_tracking (header_id, name_vendor, cost)
        VALUES (v_header_id, v_clean_vendor, v_cost_num);
    END IF;

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items_json)
    LOOP
        v_designator_id := NULLIF(TRIM(v_item->>'designator_id'), '')::bigint;
        v_item_qty_num := NULLIF(TRIM(v_item->>'qty'), '')::numeric;

        IF v_designator_id IS NULL OR v_designator_id <= 0 THEN
            RAISE EXCEPTION 'Material tidak valid.';
        END IF;

        IF v_item_qty_num IS NULL OR v_item_qty_num <= 0 OR v_item_qty_num <> trunc(v_item_qty_num) THEN
            RAISE EXCEPTION 'Kuantitas material harus bilangan bulat lebih besar dari 0.';
        END IF;

        v_item_qty := v_item_qty_num::int;

        INSERT INTO inventory.inout_tag_items (
            header_id, designator_id, qty, unit_price, action, action_id
        ) VALUES (
            v_header_id,
            v_designator_id,
            v_item_qty,
            v_cost_num,
            COALESCE((v_item->>'action'), 'request')::inventory.enum_transaction,
            COALESCE(NULLIF(TRIM(v_item->>'action_id'), ''), '-')
        );
    END LOOP;
END;
$procedure$;

-- 4.6 inventory.sp_update_inout_tag (strict integer qty & safe partial-zero accept)
CREATE OR REPLACE PROCEDURE inventory.sp_update_inout_tag(
    IN p_header_id integer,
    IN p_action character varying,
    IN p_action_id character varying,
    IN p_items_json jsonb,
    IN p_user_nik character varying DEFAULT NULL::character varying
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_header         RECORD;
    v_item           RECORD;
    v_clean_action_id character varying;
    v_clean_nik      character varying;
    v_item_qty_int   integer;
    v_accept_count   integer := 0;
BEGIN
    v_clean_action_id := TRIM(p_action_id);
    v_clean_nik := NULLIF(TRIM(p_user_nik), '');

    SELECT * INTO v_header
    FROM inventory.inout_tag_header
    WHERE id = p_header_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Transaction header not found.';
    END IF;

    IF v_header.end_status = 'closed' THEN
        RAISE EXCEPTION 'Cannot update a closed transaction.';
    END IF;
    IF v_header.end_status = 'cancel' THEN
        RAISE EXCEPTION 'Cannot update a cancelled transaction.';
    END IF;

    IF p_action = 'request' THEN
        IF v_header.request_id IS NOT NULL THEN
            RAISE EXCEPTION 'Request ID already exists. Cannot update request action.';
        END IF;

        UPDATE inventory.inout_tag_header
        SET request_id = v_clean_action_id
        WHERE id = p_header_id;

        DELETE FROM inventory.inout_tag_items
        WHERE header_id = p_header_id AND action = 'request';

        FOR v_item IN SELECT * FROM jsonb_to_recordset(p_items_json) AS x(designator_id INT, qty NUMERIC)
        LOOP
            IF v_item.qty IS NULL OR v_item.qty <= 0 OR v_item.qty <> trunc(v_item.qty) THEN
                RAISE EXCEPTION 'Kuantitas material request harus bilangan bulat > 0.';
            END IF;
            v_item_qty_int := v_item.qty::integer;

            INSERT INTO inventory.inout_tag_items (
                header_id, action, action_id, designator_id, qty
            ) VALUES (
                p_header_id, 'request', v_clean_action_id, v_item.designator_id, v_item_qty_int
            );
        END LOOP;

    ELSIF p_action = 'send' THEN
        IF v_header.send_id IS NOT NULL THEN
            RAISE EXCEPTION 'Send ID already exists. Cannot update send action.';
        END IF;

        UPDATE inventory.inout_tag_header
        SET send_id = v_clean_action_id,
            send_time = CURRENT_TIMESTAMP,
            nik_send = COALESCE(v_clean_nik, nik_send),
            end_status = 'in_transit'
        WHERE id = p_header_id;

        FOR v_item IN SELECT * FROM jsonb_to_recordset(p_items_json) AS x(designator_id INT, qty NUMERIC)
        LOOP
            IF v_item.qty IS NULL OR v_item.qty <= 0 OR v_item.qty <> trunc(v_item.qty) THEN
                RAISE EXCEPTION 'Kuantitas material send harus bilangan bulat > 0.';
            END IF;
            v_item_qty_int := v_item.qty::integer;

            INSERT INTO inventory.inout_tag_items (
                header_id, action, action_id, designator_id, qty
            ) VALUES (
                p_header_id, 'send', v_clean_action_id, v_item.designator_id, v_item_qty_int
            );
        END LOOP;

    ELSIF p_action = 'accept' THEN
        IF v_header.accept_id IS NOT NULL THEN
            RAISE EXCEPTION 'Accept ID already exists. Cannot update accept action.';
        END IF;

        UPDATE inventory.inout_tag_header
        SET accept_id = v_clean_action_id,
            accept_time = CURRENT_TIMESTAMP,
            nik_accept = COALESCE(v_clean_nik, nik_accept),
            end_status = 'closed'
        WHERE id = p_header_id;

        FOR v_item IN SELECT * FROM jsonb_to_recordset(p_items_json) AS x(designator_id INT, qty NUMERIC)
        LOOP
            IF v_item.qty IS NULL OR v_item.qty < 0 OR v_item.qty <> trunc(v_item.qty) THEN
                RAISE EXCEPTION 'Kuantitas material accept harus bilangan bulat non-negatif.';
            END IF;
            v_item_qty_int := v_item.qty::integer;

            IF v_item_qty_int = 0 THEN
                CONTINUE;
            END IF;

            v_accept_count := v_accept_count + 1;
            INSERT INTO inventory.inout_tag_items (
                header_id, action, action_id, designator_id, qty
            ) VALUES (
                p_header_id, 'accept', v_clean_action_id, v_item.designator_id, v_item_qty_int
            );
        END LOOP;

        IF v_accept_count = 0 THEN
            RAISE EXCEPTION 'Minimal 1 item harus diterima dengan kuantitas > 0.';
        END IF;

        CALL inventory.sp_close_inout_tag(p_header_id, COALESCE(v_clean_nik, v_clean_action_id));

    ELSE
        RAISE EXCEPTION 'Unknown action type: %', p_action;
    END IF;
END;
$procedure$;

-- 4.7 inventory.sp_adjustment (FOR UPDATE + RETURNING qty_stock)
CREATE OR REPLACE PROCEDURE inventory.sp_adjustment(
    IN p_warehouse_id integer,
    IN p_designator_id integer,
    IN p_qty_delta integer,
    IN p_reference character varying,
    IN p_notes text DEFAULT NULL::text,
    IN p_created_by character varying DEFAULT NULL::character varying
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_current_stock INTEGER;
    v_qty_after     INTEGER;
BEGIN
    IF p_qty_delta = 0 THEN
        RAISE EXCEPTION 'qty_delta tidak boleh 0';
    END IF;

    SELECT qty_stock INTO v_current_stock
    FROM inventory.stock_balance
    WHERE warehouse_id = p_warehouse_id
      AND designator_id = p_designator_id
    FOR UPDATE;

    IF NOT FOUND THEN
        IF p_qty_delta < 0 THEN
            RAISE EXCEPTION 'Stok tidak mencukupi untuk adjustment negatif: warehouse=%, designator=%, delta=%',
                p_warehouse_id, p_designator_id, p_qty_delta;
        END IF;
    ELSIF v_current_stock + p_qty_delta < 0 THEN
        RAISE EXCEPTION 'Stok tidak mencukupi untuk adjustment: tersedia=%, delta=%',
            v_current_stock, p_qty_delta;
    END IF;

    INSERT INTO inventory.stock_balance (warehouse_id, designator_id, qty_stock, updated_at)
    VALUES (p_warehouse_id, p_designator_id, p_qty_delta, NOW())
    ON CONFLICT (warehouse_id, designator_id)
    DO UPDATE SET
        qty_stock = inventory.stock_balance.qty_stock + p_qty_delta,
        updated_at = NOW()
    RETURNING qty_stock INTO v_qty_after;

    INSERT INTO inventory.stock_movement
        (warehouse_id, designator_id, movement_type, qty_delta, qty_after, reference_trx, notes, created_by)
    VALUES
        (p_warehouse_id, p_designator_id, 'adjustment', p_qty_delta, v_qty_after, p_reference, p_notes, p_created_by);
END;
$procedure$;

-- 4.8 inventory.sp_opening_balance (non-negative check + RETURNING qty_stock)
CREATE OR REPLACE PROCEDURE inventory.sp_opening_balance(
    IN p_warehouse_id integer,
    IN p_designator_id integer,
    IN p_qty integer,
    IN p_reference character varying DEFAULT 'OPENING-BALANCE'::character varying,
    IN p_created_by character varying DEFAULT 'SYSTEM'::character varying
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_qty_after INTEGER;
BEGIN
    IF p_qty IS NULL OR p_qty < 0 THEN
        RAISE EXCEPTION 'qty opening_balance tidak boleh negatif: %', p_qty;
    END IF;

    INSERT INTO inventory.stock_balance (warehouse_id, designator_id, qty_stock, updated_at)
    VALUES (p_warehouse_id, p_designator_id, p_qty, NOW())
    ON CONFLICT (warehouse_id, designator_id)
    DO UPDATE SET
        qty_stock = EXCLUDED.qty_stock,
        updated_at = NOW()
    RETURNING qty_stock INTO v_qty_after;

    INSERT INTO inventory.stock_movement
        (warehouse_id, designator_id, movement_type, qty_delta, qty_after, reference_trx, created_by)
    VALUES
        (p_warehouse_id, p_designator_id, 'opening_balance', p_qty, v_qty_after, p_reference, p_created_by);
END;
$procedure$;

-- 4.9 inventory.sp_receive_material (RETURNING qty_stock)
CREATE OR REPLACE PROCEDURE inventory.sp_receive_material(
    IN p_warehouse_id integer,
    IN p_designator_id integer,
    IN p_qty integer,
    IN p_reference character varying,
    IN p_notes text DEFAULT NULL::text,
    IN p_created_by character varying DEFAULT NULL::character varying
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_qty_after INTEGER;
BEGIN
    IF p_qty IS NULL OR p_qty <= 0 THEN
        RAISE EXCEPTION 'qty receive harus > 0, received: %', p_qty;
    END IF;

    INSERT INTO inventory.stock_balance (warehouse_id, designator_id, qty_stock, updated_at)
    VALUES (p_warehouse_id, p_designator_id, p_qty, NOW())
    ON CONFLICT (warehouse_id, designator_id)
    DO UPDATE SET
        qty_stock = inventory.stock_balance.qty_stock + p_qty,
        updated_at = NOW()
    RETURNING qty_stock INTO v_qty_after;

    INSERT INTO inventory.stock_movement
        (warehouse_id, designator_id, movement_type, qty_delta, qty_after, reference_trx, notes, created_by)
    VALUES
        (p_warehouse_id, p_designator_id, 'receive', p_qty, v_qty_after, p_reference, p_notes, p_created_by);
END;
$procedure$;

-- 4.10 inventory.sp_insert_return_item (strict integer qty validation)
CREATE OR REPLACE PROCEDURE inventory.sp_insert_return_item(
    IN p_return_header_id bigint,
    IN p_sap_out_item_id bigint,
    IN p_designator_id bigint,
    IN p_qty numeric
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_qty_int              INTEGER;
    v_qty_req              INTEGER;
    v_qty_used             INTEGER;
    v_qty_pending_returned INTEGER;
    v_qty_available        INTEGER;
BEGIN
    IF p_qty IS NULL OR p_qty <= 0 OR p_qty <> trunc(p_qty) THEN
        RAISE EXCEPTION 'QTY Return harus berupa bilangan bulat lebih besar dari 0.';
    END IF;
    v_qty_int := p_qty::integer;

    SELECT qty_req, COALESCE(qty_used, 0)
    INTO v_qty_req, v_qty_used
    FROM inventory.sap_out_items
    WHERE id = p_sap_out_item_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Item SAP Out id=% tidak ditemukan.', p_sap_out_item_id;
    END IF;

    SELECT COALESCE(SUM(rmi.qty), 0)::integer
    INTO v_qty_pending_returned
    FROM inventory.return_material_items rmi
    JOIN inventory.return_material_header rmh ON rmh.id = rmi.header_id
    WHERE rmi.sap_out_item_id = p_sap_out_item_id
      AND rmh.end_status IN ('wait_approve', 'pending');

    v_qty_available := v_qty_req - v_qty_used - v_qty_pending_returned;

    IF v_qty_int > v_qty_available THEN
        RAISE EXCEPTION 'QTY Return (%) melebihi sisa stok di teknisi. Tersedia untuk return: % (Req: %, Selesai: %, Pending Return: %)',
            v_qty_int, v_qty_available, v_qty_req, v_qty_used, v_qty_pending_returned;
    END IF;

    INSERT INTO inventory.return_material_items (header_id, designator_id, sap_out_item_id, qty)
    VALUES (p_return_header_id, p_designator_id, p_sap_out_item_id, v_qty_int);
END;
$procedure$;

-- 4.11 inventory.sp_create_return_request (lpad anti-overflow + FOR UPDATE sap_out_header)
CREATE OR REPLACE FUNCTION inventory.sp_create_return_request(
    p_sap_out_id bigint,
    p_nik_teknisi character varying,
    p_warehouse_id bigint,
    p_notes text,
    p_items jsonb,
    p_created_by character varying
)
RETURNS character varying
LANGUAGE plpgsql
AS $function$
DECLARE
    v_header_id BIGINT;
    v_id_trx    VARCHAR;
    v_intls     VARCHAR;
    v_yymm      VARCHAR;
    v_seq       VARCHAR;
    v_item      JSONB;
BEGIN
    PERFORM 1
    FROM inventory.sap_out_header
    WHERE id = p_sap_out_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Transaksi SAP Out id=% tidak ditemukan.', p_sap_out_id;
    END IF;

    SELECT COALESCE(NULLIF(intls, ''), 'WH')
    INTO v_intls
    FROM inventory.mas_wh
    WHERE id = p_warehouse_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Gudang tujuan id=% tidak ditemukan.', p_warehouse_id;
    END IF;

    v_yymm := to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Jakarta', 'YYMM');
    v_seq := lpad(nextval('inventory.trx_return_seq')::text, 4, '0');

    v_id_trx := 'TRX-RETURN-' || TRIM(p_nik_teknisi) || '-' || v_intls || '-' || v_yymm || v_seq;

    INSERT INTO inventory.return_material_header (
        id_trx, sap_out_id, nik_teknisi, warehouse_id, notes, created_by, created_at, end_status
    )
    VALUES (
        v_id_trx, p_sap_out_id, TRIM(p_nik_teknisi), p_warehouse_id, p_notes, p_created_by, NOW(), 'wait_approve'
    )
    RETURNING id INTO v_header_id;

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
    LOOP
        CALL inventory.sp_insert_return_item(
            v_header_id,
            (v_item->>'sap_out_item_id')::BIGINT,
            (v_item->>'designator_id')::BIGINT,
            (v_item->>'qty')::NUMERIC
        );
    END LOOP;

    RETURN v_id_trx;
END;
$function$;

-- 4.12 inventory.sp_record_rekon_lensa_v2 (strict integer qty + NUMERIC(12,2) + header lock)
CREATE OR REPLACE PROCEDURE inventory.sp_record_rekon_lensa_v2(
    IN p_id_trx character varying,
    IN p_id_pemakaian character varying,
    IN p_wo_number character varying,
    IN p_wo_type character varying,
    IN p_nik_teknisi character varying,
    IN p_name_gudang character varying,
    IN p_name_sa character varying,
    IN p_notes text,
    IN p_create_by character varying,
    IN p_materials json
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_clean_id_trx       VARCHAR := TRIM(p_id_trx);
    v_clean_pemakaian_id VARCHAR := NULLIF(TRIM(p_id_pemakaian), '');
    v_clean_wo_number    VARCHAR := NULLIF(TRIM(p_wo_number), '');
    v_clean_wo_type      VARCHAR := NULLIF(TRIM(p_wo_type), '');
    v_clean_nik_teknisi  VARCHAR := TRIM(p_nik_teknisi);
    v_clean_name_gudang  VARCHAR := NULLIF(TRIM(p_name_gudang), '');
    v_clean_name_sa      VARCHAR := NULLIF(TRIM(p_name_sa), '');
    v_clean_create_by    VARCHAR := TRIM(p_create_by);
    v_pemakaian_bigint   BIGINT;

    v_header_id           BIGINT;
    v_material_id         INT;
    v_sap_out_id          BIGINT;
    v_warehouse_id        INT;
    v_qty_int             INT;
    v_unit_price_num      NUMERIC(12,2);
    v_remaining_qty       INT;
    v_item                RECORD;
    v_deduct_qty          INT;
    v_all_closed          BOOLEAN;
    v_mat                 RECORD;
    v_clean_out_sap       VARCHAR;
    v_clean_designator_id VARCHAR;
    v_mat_count           INT := 0;
BEGIN
    IF v_clean_id_trx IS NULL OR v_clean_id_trx = '' THEN
        RAISE EXCEPTION 'id_trx wajib diisi.';
    END IF;

    IF v_clean_pemakaian_id IS NULL THEN
        RAISE EXCEPTION 'id_pemakaian wajib diisi.';
    END IF;

    IF v_clean_pemakaian_id ~ '^\d+$' THEN
        v_pemakaian_bigint := v_clean_pemakaian_id::bigint;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('rekon_lensa_pem:' || v_clean_pemakaian_id));
    IF v_clean_wo_number IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtext('rekon_wo:' || v_clean_wo_number));
    END IF;

    IF v_pemakaian_bigint IS NOT NULL OR v_clean_wo_number IS NOT NULL THEN
        PERFORM 1
        FROM inventory.wo_lensa_header
        WHERE (v_pemakaian_bigint IS NOT NULL AND pemakaian_id = v_pemakaian_bigint)
           OR (v_clean_wo_number IS NOT NULL AND wo_number = v_clean_wo_number)
        FOR UPDATE;
    END IF;

    IF EXISTS (SELECT 1 FROM inventory.rekon_used_header WHERE id_trx = v_clean_id_trx) THEN
        RAISE EXCEPTION 'id_trx % sudah tercatat di rekon_used_header.', v_clean_id_trx;
    END IF;

    IF EXISTS (SELECT 1 FROM inventory.rekon_used_header WHERE id_pemakaian = v_clean_pemakaian_id) THEN
        RAISE EXCEPTION 'Pemakaian ID % (WO %) sudah pernah direkonsiliasi.',
            v_clean_pemakaian_id, COALESCE(v_clean_wo_number, '-');
    END IF;

    IF v_clean_wo_number IS NOT NULL AND EXISTS (
        SELECT 1 FROM inventory.rekon_used_header WHERE wo_number = v_clean_wo_number
    ) THEN
        RAISE EXCEPTION 'WO Number % sudah pernah direkonsiliasi di Rekon Lensa.', v_clean_wo_number;
    END IF;

    IF v_clean_wo_number IS NOT NULL AND EXISTS (
        SELECT 1 FROM inventory.transaction_used_header WHERE wo_number = v_clean_wo_number
    ) THEN
        RAISE EXCEPTION 'WO Number % sudah pernah digunakan di Rekon Intech.', v_clean_wo_number;
    END IF;

    INSERT INTO inventory.rekon_used_header (
        id_trx, id_pemakaian, wo_number, wo_type, nik_teknisi, name_gudang, name_sa, notes, create_by
    ) VALUES (
        v_clean_id_trx,
        v_clean_pemakaian_id,
        v_clean_wo_number,
        v_clean_wo_type,
        v_clean_nik_teknisi,
        v_clean_name_gudang,
        v_clean_name_sa,
        p_notes,
        v_clean_create_by
    ) RETURNING id INTO v_header_id;

    FOR v_mat IN
        SELECT *
        FROM json_populate_recordset(null::record, p_materials) AS (
            out_sap VARCHAR,
            designator_id VARCHAR,
            qty NUMERIC,
            unit_price NUMERIC
        )
    LOOP
        v_mat_count := v_mat_count + 1;
        v_clean_out_sap := TRIM(v_mat.out_sap);
        v_clean_designator_id := TRIM(v_mat.designator_id);

        IF v_mat.qty IS NULL OR v_mat.qty <= 0 OR v_mat.qty <> trunc(v_mat.qty) THEN
            RAISE EXCEPTION 'QTY material % harus berupa bilangan bulat lebih dari 0.', COALESCE(v_clean_designator_id, '-');
        END IF;

        v_qty_int := v_mat.qty::integer;
        v_remaining_qty := v_qty_int;
        v_unit_price_num := COALESCE(v_mat.unit_price, 0)::NUMERIC(12,2);

        SELECT id INTO v_material_id
        FROM inventory.materials
        WHERE code = v_clean_designator_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Material dengan code % tidak ditemukan.', v_clean_designator_id;
        END IF;

        INSERT INTO inventory.rekon_used_list (
            rekon_used_id, out_sap, designator_id, qty, unit_price
        ) VALUES (
            v_header_id, v_clean_out_sap, v_clean_designator_id, v_qty_int, v_unit_price_num
        );

        SELECT id, warehouse_id INTO v_sap_out_id, v_warehouse_id
        FROM inventory.sap_out_header
        WHERE sap_number = v_clean_out_sap
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'SAP Out dengan nomor % tidak ditemukan.', v_clean_out_sap;
        END IF;

        FOR v_item IN
            SELECT id, qty_req, COALESCE(qty_used, 0) AS qty_used
            FROM inventory.sap_out_items
            WHERE header_id = v_sap_out_id AND designator_id = v_material_id
            ORDER BY id ASC
            FOR UPDATE
        LOOP
            IF v_remaining_qty <= 0 THEN
                EXIT;
            END IF;

            IF v_item.qty_req > v_item.qty_used THEN
                v_deduct_qty := LEAST(v_remaining_qty, v_item.qty_req - v_item.qty_used);

                UPDATE inventory.sap_out_items
                SET qty_used = COALESCE(qty_used, 0) + v_deduct_qty
                WHERE id = v_item.id;

                v_remaining_qty := v_remaining_qty - v_deduct_qty;
            END IF;
        END LOOP;

        IF v_remaining_qty > 0 THEN
            RAISE EXCEPTION 'QTY Used melebihi sisa QTY Request di SAP Out % untuk material %',
                v_clean_out_sap, v_clean_designator_id;
        END IF;

        CALL inventory.sp_record_material_used(
            v_warehouse_id,
            v_material_id,
            v_qty_int,
            LEFT(v_clean_id_trx, 50),
            p_notes,
            v_clean_create_by
        );

        SELECT bool_and(qty_req = COALESCE(qty_used, 0)) INTO v_all_closed
        FROM inventory.sap_out_items
        WHERE header_id = v_sap_out_id;

        IF v_all_closed THEN
            UPDATE inventory.sap_out_header
            SET end_status = 'close'
            WHERE id = v_sap_out_id;
        END IF;
    END LOOP;

    IF v_mat_count = 0 THEN
        RAISE EXCEPTION 'Daftar material rekon tidak boleh kosong.';
    END IF;

    IF v_pemakaian_bigint IS NOT NULL AND v_clean_wo_number IS NOT NULL THEN
        UPDATE inventory.wo_lensa_header
        SET rekon_check = TRUE
        WHERE pemakaian_id = v_pemakaian_bigint
          AND wo_number = v_clean_wo_number
          AND (rekon_check IS FALSE OR rekon_check IS NULL);
    ELSIF v_pemakaian_bigint IS NOT NULL THEN
        UPDATE inventory.wo_lensa_header
        SET rekon_check = TRUE
        WHERE pemakaian_id = v_pemakaian_bigint
          AND (rekon_check IS FALSE OR rekon_check IS NULL);
    END IF;
END;
$procedure$;

-- 4.13 inventory.sp_submit_rekon_intech (strict integer qty validation)
CREATE OR REPLACE PROCEDURE inventory.sp_submit_rekon_intech(
    IN p_id_trx character varying,
    IN p_nik character varying,
    IN p_sap_out_id character varying,
    IN p_wo_number character varying,
    IN p_wo_type character varying,
    IN p_name_sa character varying,
    IN p_name_wh character varying,
    IN p_created_by character varying,
    IN p_items jsonb
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_clean_id_trx     VARCHAR := TRIM(p_id_trx);
    v_clean_nik        VARCHAR := TRIM(p_nik);
    v_clean_wo_number  VARCHAR := TRIM(p_wo_number);
    v_clean_name_sa    VARCHAR := NULLIF(TRIM(p_name_sa), '');
    v_clean_name_wh    VARCHAR := NULLIF(TRIM(p_name_wh), '');
    v_clean_created_by VARCHAR := TRIM(p_created_by);

    v_header_id         BIGINT;
    v_warehouse_id      INT;
    v_item              RECORD;
    v_qty_int           INT;
    v_all_closed        BOOLEAN;
    v_existing_header   RECORD;
    v_sap_out_id_bigint BIGINT;
    v_wo_type           inventory.enum_wo_type;
BEGIN
    v_sap_out_id_bigint := TRIM(p_sap_out_id)::bigint;

    IF p_wo_type IS NULL OR TRIM(p_wo_type) = '' THEN
        RAISE EXCEPTION 'WO Type tidak boleh kosong';
    END IF;

    IF v_clean_wo_number IS NULL OR v_clean_wo_number = '' THEN
        RAISE EXCEPTION 'WO Number tidak boleh kosong';
    END IF;

    v_wo_type := LOWER(TRIM(REPLACE(p_wo_type, ' ', '_')))::inventory.enum_wo_type;

    PERFORM pg_advisory_xact_lock(hashtext('rekon_intech:' || v_sap_out_id_bigint::text || ':' || v_clean_wo_number));

    SELECT id INTO v_existing_header
    FROM inventory.transaction_used_header
    WHERE id_trx = v_clean_id_trx
    LIMIT 1;

    IF FOUND THEN
        RAISE EXCEPTION 'id_trx % sudah ada di transaction_used_header', v_clean_id_trx;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM inventory.transaction_used_header
        WHERE sap_out_id = v_sap_out_id_bigint
          AND wo_number = v_clean_wo_number
    ) THEN
        RAISE EXCEPTION 'WO Number % sudah tercatat pada SAP Out ID %', v_clean_wo_number, v_sap_out_id_bigint;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM inventory.rekon_used_header
        WHERE wo_number = v_clean_wo_number
    ) THEN
        RAISE EXCEPTION 'WO Number % sudah direkon melalui Rekon Lensa.', v_clean_wo_number;
    END IF;

    SELECT warehouse_id INTO v_warehouse_id
    FROM inventory.sap_out_header
    WHERE id = v_sap_out_id_bigint
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'SAP Out header dengan id % tidak ditemukan', p_sap_out_id;
    END IF;

    INSERT INTO inventory.transaction_used_header (
        id_trx, sap_out_id, nik_teknisi, wo_number, wo_type,
        name_sa, name_wh, created_by, created_at
    )
    VALUES (
        v_clean_id_trx, v_sap_out_id_bigint, v_clean_nik, v_clean_wo_number, v_wo_type,
        v_clean_name_sa, v_clean_name_wh, v_clean_created_by, NOW()
    )
    RETURNING id INTO v_header_id;

    FOR v_item IN
        SELECT * FROM jsonb_to_recordset(p_items) AS (
            designator_id INT,
            sap_out_item_id BIGINT,
            qty NUMERIC,
            notes TEXT
        )
    LOOP
        IF v_item.qty IS NULL OR v_item.qty <= 0 OR v_item.qty <> trunc(v_item.qty) THEN
            RAISE EXCEPTION 'Qty untuk sap_out_item_id % harus bilangan bulat > 0.', v_item.sap_out_item_id;
        END IF;

        v_qty_int := v_item.qty::integer;

        PERFORM 1 FROM inventory.sap_out_items
        WHERE id = v_item.sap_out_item_id
        FOR UPDATE;

        IF NOT EXISTS (
            SELECT 1 FROM inventory.sap_out_items
            WHERE id = v_item.sap_out_item_id
              AND v_qty_int <= (qty_req - COALESCE(qty_used, 0))
        ) THEN
            RAISE EXCEPTION 'Qty % melebihi sisa untuk sap_out_item_id %',
                v_qty_int, v_item.sap_out_item_id;
        END IF;

        INSERT INTO inventory.transaction_used_item (
            used_id, designator_id, qty, notes
        )
        VALUES (
            v_header_id, v_item.designator_id, v_qty_int, NULLIF(TRIM(v_item.notes), '')
        );

        UPDATE inventory.sap_out_items
        SET qty_used = COALESCE(qty_used, 0) + v_qty_int
        WHERE id = v_item.sap_out_item_id;

        CALL inventory.sp_record_material_used(
            v_warehouse_id,
            v_item.designator_id,
            v_qty_int,
            v_clean_id_trx,
            NULLIF(TRIM(v_item.notes), ''),
            v_clean_created_by
        );
    END LOOP;

    SELECT bool_and(qty_req = COALESCE(qty_used, 0)) INTO v_all_closed
    FROM inventory.sap_out_items
    WHERE header_id = v_sap_out_id_bigint;

    IF v_all_closed THEN
        UPDATE inventory.sap_out_header
        SET end_status = 'close'
        WHERE id = v_sap_out_id_bigint;
    END IF;
END;
$procedure$;

-- ============================================================================
-- 5. New Atomic SPs Replacing Direct TS Mutations (Stock Opname & Rejected WO)
-- ============================================================================

CREATE OR REPLACE PROCEDURE inventory.sp_create_stock_opname(
    IN p_warehouse_id integer,
    IN p_warehouse_name character varying,
    IN p_details jsonb,
    IN p_total_items integer,
    IN p_total_difference integer,
    IN p_created_by character varying,
    IN p_status character varying,
    OUT p_id integer,
    OUT p_canonical_wh_name character varying,
    OUT p_final_status character varying,
    OUT p_created_at timestamptz,
    OUT p_updated_at timestamptz
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_clean_status VARCHAR := LOWER(TRIM(COALESCE(p_status, 'pending')));
BEGIN
    IF p_details IS NULL OR jsonb_typeof(p_details) <> 'array' THEN
        RAISE EXCEPTION 'Detail stock opname wajib berupa JSON array.';
    END IF;

    IF v_clean_status NOT IN ('pending', 'approved') THEN
        RAISE EXCEPTION 'Status awal stock opname tidak valid: %', p_status;
    END IF;

    SELECT name INTO p_canonical_wh_name
    FROM inventory.mas_wh
    WHERE id = p_warehouse_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Gudang id=% tidak ditemukan.', p_warehouse_id;
    END IF;

    p_canonical_wh_name := COALESCE(NULLIF(TRIM(p_canonical_wh_name), ''), NULLIF(TRIM(p_warehouse_name), ''), 'UNKNOWN');
    p_final_status := v_clean_status;

    INSERT INTO inventory.stock_opname_log (
        warehouse_id, warehouse_name, details, total_items, total_difference,
        created_by, status, approved_by, approved_at
    ) VALUES (
        p_warehouse_id,
        p_canonical_wh_name,
        p_details,
        COALESCE(p_total_items, jsonb_array_length(p_details)),
        COALESCE(p_total_difference, 0),
        TRIM(p_created_by),
        p_final_status,
        CASE WHEN p_final_status = 'approved' THEN TRIM(p_created_by) ELSE NULL END,
        CASE WHEN p_final_status = 'approved' THEN NOW() ELSE NULL END
    )
    RETURNING id, created_at, updated_at
    INTO p_id, p_created_at, p_updated_at;
END;
$procedure$;

CREATE OR REPLACE PROCEDURE inventory.sp_approve_stock_opname(
    IN p_id integer,
    IN p_approved_by character varying
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_status VARCHAR(20);
BEGIN
    SELECT status INTO v_status
    FROM inventory.stock_opname_log
    WHERE id = p_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Data stock opname id=% tidak ditemukan.', p_id;
    END IF;

    IF v_status <> 'pending' THEN
        RAISE EXCEPTION 'Data stock opname id=% sudah diproses (status=%).', p_id, v_status;
    END IF;

    UPDATE inventory.stock_opname_log
    SET status = 'approved',
        approved_by = TRIM(p_approved_by),
        approved_at = NOW()
    WHERE id = p_id;
END;
$procedure$;

CREATE OR REPLACE PROCEDURE inventory.sp_reject_stock_opname(
    IN p_id integer,
    IN p_rejected_by character varying,
    IN p_reason text
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_status       VARCHAR(20);
    v_clean_reason TEXT := TRIM(COALESCE(p_reason, ''));
BEGIN
    IF LENGTH(v_clean_reason) < 5 THEN
        RAISE EXCEPTION 'Alasan penolakan minimal 5 karakter.';
    END IF;

    SELECT status INTO v_status
    FROM inventory.stock_opname_log
    WHERE id = p_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Data stock opname id=% tidak ditemukan.', p_id;
    END IF;

    IF v_status <> 'pending' THEN
        RAISE EXCEPTION 'Data stock opname id=% sudah diproses (status=%).', p_id, v_status;
    END IF;

    UPDATE inventory.stock_opname_log
    SET status = 'rejected',
        approved_by = TRIM(p_rejected_by),
        approved_at = NOW(),
        approval_reason = v_clean_reason
    WHERE id = p_id;
END;
$procedure$;

CREATE OR REPLACE PROCEDURE inventory.sp_delete_rejected_wo_lensa(
    IN p_header_id bigint
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_pemakaian_id BIGINT;
    v_wo_number    VARCHAR;
BEGIN
    SELECT pemakaian_id, wo_number
    INTO v_pemakaian_id, v_wo_number
    FROM inventory.wo_lensa_header
    WHERE id = p_header_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM inventory.rekon_used_header ruh
        WHERE (v_pemakaian_id IS NOT NULL AND TRIM(ruh.id_pemakaian) = v_pemakaian_id::text)
           OR (v_wo_number IS NOT NULL AND TRIM(ruh.wo_number) = TRIM(v_wo_number))
    ) THEN
        RAISE EXCEPTION 'WO Lensa id=% sudah memiliki rekon; gunakan sp_rollback_rekon_lensa_by_pemakaian.', p_header_id;
    END IF;

    DELETE FROM inventory.wo_lensa_list WHERE header_id = p_header_id;
    DELETE FROM inventory.wo_lensa_header WHERE id = p_header_id;
END;
$procedure$;

REVOKE ALL ON PROCEDURE inventory.sp_create_stock_opname(integer, character varying, jsonb, integer, integer, character varying, character varying) FROM PUBLIC;
GRANT EXECUTE ON PROCEDURE inventory.sp_create_stock_opname(integer, character varying, jsonb, integer, integer, character varying, character varying) TO imam, mtms_app;

REVOKE ALL ON PROCEDURE inventory.sp_approve_stock_opname(integer, character varying) FROM PUBLIC;
GRANT EXECUTE ON PROCEDURE inventory.sp_approve_stock_opname(integer, character varying) TO imam, mtms_app;

REVOKE ALL ON PROCEDURE inventory.sp_reject_stock_opname(integer, character varying, text) FROM PUBLIC;
GRANT EXECUTE ON PROCEDURE inventory.sp_reject_stock_opname(integer, character varying, text) TO imam, mtms_app;

REVOKE ALL ON PROCEDURE inventory.sp_delete_rejected_wo_lensa(bigint) FROM PUBLIC;
GRANT EXECUTE ON PROCEDURE inventory.sp_delete_rejected_wo_lensa(bigint) TO imam, mtms_app;

-- ============================================================================
-- 6. Reconcile Live Status Drift, Align *_archive Schemas, & Pin Search Path
-- ============================================================================

-- 6.1 Reconcile sap_out_header rows marked 'intech' where all items are fully closed
UPDATE inventory.sap_out_header soh
SET end_status = 'close'
WHERE soh.end_status = 'intech'
  AND EXISTS (SELECT 1 FROM inventory.sap_out_items soi WHERE soi.header_id = soh.id)
  AND NOT EXISTS (
      SELECT 1
      FROM inventory.sap_out_items soi
      WHERE soi.header_id = soh.id
        AND soi.qty_req <> COALESCE(soi.qty_used, 0)
  );

-- 6.2 Align archive schemas with Migration 072 columns & Primary Keys
ALTER TABLE inventory.wo_lensa_header_archive
    ADD COLUMN IF NOT EXISTS warehouse_id INTEGER;

ALTER TABLE inventory.out_lensa_ref_header_archive
    ADD COLUMN IF NOT EXISTS warehouse_id INTEGER;

ALTER TABLE inventory.out_lensa_ref_list_archive
    ADD COLUMN IF NOT EXISTS qty_req NUMERIC(10,2) DEFAULT NULL::numeric;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.wo_lensa_header_archive'::regclass AND contype = 'p'
    ) THEN
        ALTER TABLE inventory.wo_lensa_header_archive ADD PRIMARY KEY (id);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.wo_lensa_list_archive'::regclass AND contype = 'p'
    ) THEN
        ALTER TABLE inventory.wo_lensa_list_archive ADD PRIMARY KEY (id);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.out_lensa_ref_header_archive'::regclass AND contype = 'p'
    ) THEN
        ALTER TABLE inventory.out_lensa_ref_header_archive ADD PRIMARY KEY (id);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.out_lensa_ref_list_archive'::regclass AND contype = 'p'
    ) THEN
        ALTER TABLE inventory.out_lensa_ref_list_archive ADD PRIMARY KEY (id);
    END IF;
END $$;

CREATE OR REPLACE PROCEDURE inventory.sp_archive_old_inventory_records(
    IN p_cutoff_months integer DEFAULT 6,
    IN p_prune_log_days integer DEFAULT 60
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_cutoff_date DATE;
    v_log_cutoff  TIMESTAMPTZ;
    v_wo_count    INTEGER := 0;
    v_out_count   INTEGER := 0;
    v_log_count   INTEGER := 0;
BEGIN
    v_cutoff_date := (CURRENT_DATE - (p_cutoff_months || ' months')::INTERVAL)::DATE;
    v_log_cutoff := CURRENT_TIMESTAMP - (p_prune_log_days || ' days')::INTERVAL;

    -- 3.1 Archive reconciled WO Lensa records older than cutoff date
    CREATE TEMP TABLE tmp_wo_to_archive ON COMMIT DROP AS
    SELECT id
    FROM inventory.wo_lensa_header
    WHERE rekon_check IS TRUE
      AND formatted_date IS NOT NULL
      AND formatted_date < v_cutoff_date;

    IF EXISTS (SELECT 1 FROM tmp_wo_to_archive) THEN
        INSERT INTO inventory.wo_lensa_header_archive (
            id, pemakaian_id, gi_number, nama_gudang, warehouse_id, nik_pemakai, tanggal_update,
            type, wbs, wo_number, created_at, formatted_date, rekon_check, archived_at
        )
        SELECT h.id, h.pemakaian_id, h.gi_number, h.nama_gudang, h.warehouse_id, h.nik_pemakai, h.tanggal_update,
               h.type, h.wbs, h.wo_number, h.created_at, h.formatted_date, h.rekon_check, CURRENT_TIMESTAMP
        FROM inventory.wo_lensa_header h
        JOIN tmp_wo_to_archive t ON h.id = t.id
        ON CONFLICT (id) DO NOTHING;

        INSERT INTO inventory.wo_lensa_list_archive (
            id, header_id, material_id, material_desc, qty_pemakaian, uom, created_at, archived_at
        )
        SELECT l.id, l.header_id, l.material_id, l.material_desc, l.qty_pemakaian, l.uom, l.created_at, CURRENT_TIMESTAMP
        FROM inventory.wo_lensa_list l
        JOIN tmp_wo_to_archive t ON l.header_id = t.id
        ON CONFLICT (id) DO NOTHING;

        DELETE FROM inventory.wo_lensa_list l
        USING tmp_wo_to_archive t
        WHERE l.header_id = t.id;

        DELETE FROM inventory.wo_lensa_header h
        USING tmp_wo_to_archive t
        WHERE h.id = t.id;

        GET DIAGNOSTICS v_wo_count = ROW_COUNT;
    END IF;

    -- 3.2 Archive reconciled Out Lensa records older than cutoff date
    CREATE TEMP TABLE tmp_out_to_archive ON COMMIT DROP AS
    SELECT id
    FROM inventory.out_lensa_ref_header
    WHERE sap_out_check IS TRUE
      AND formatted_date IS NOT NULL
      AND formatted_date < v_cutoff_date;

    IF EXISTS (SELECT 1 FROM tmp_out_to_archive) THEN
        INSERT INTO inventory.out_lensa_ref_header_archive (
            id, reservation_id, project_id, mitra, nik_pemakai, tgl_entry, formatted_date,
            nama_gudang, warehouse_id, regional, reservation_id_sap, scraped_by_username, gi_number,
            status_proses, sap_out_check, created_at, updated_at, archived_at
        )
        SELECT h.id, h.reservation_id, h.project_id, h.mitra, h.nik_pemakai, h.tgl_entry, h.formatted_date,
               h.nama_gudang, h.warehouse_id, h.regional, h.reservation_id_sap, h.scraped_by_username, h.gi_number,
               h.status_proses, h.sap_out_check, h.created_at, h.updated_at, CURRENT_TIMESTAMP
        FROM inventory.out_lensa_ref_header h
        JOIN tmp_out_to_archive t ON h.id = t.id
        ON CONFLICT (id) DO NOTHING;

        INSERT INTO inventory.out_lensa_ref_list_archive (
            id, header_id, material_id, material_desc, qty_req, qty_approve, created_at, archived_at
        )
        SELECT l.id, l.header_id, l.material_id, l.material_desc, l.qty_req, l.qty_approve, l.created_at, CURRENT_TIMESTAMP
        FROM inventory.out_lensa_ref_list l
        JOIN tmp_out_to_archive t ON l.header_id = t.id
        ON CONFLICT (id) DO NOTHING;

        DELETE FROM inventory.out_lensa_ref_list l
        USING tmp_out_to_archive t
        WHERE l.header_id = t.id;

        DELETE FROM inventory.out_lensa_ref_header h
        USING tmp_out_to_archive t
        WHERE h.id = t.id;

        GET DIAGNOSTICS v_out_count = ROW_COUNT;
    END IF;

    -- 3.3 Prune transient scraper logs
    DELETE FROM inventory.scraper_cronjob_log
    WHERE timestamp < v_log_cutoff;
    GET DIAGNOSTICS v_log_count = ROW_COUNT;

    RAISE NOTICE 'Archival complete: % WO headers, % Out Lensa headers archived; % logs pruned.',
        v_wo_count, v_out_count, v_log_count;
END;
$procedure$;

-- 6.3 Pin search_path on cron-invoked procedures
ALTER PROCEDURE inventory.sp_calculate_stock_policy_nightly()
    SET search_path = inventory, public, pg_temp;

ALTER PROCEDURE analytics.sp_refresh_kpro_mview_safe()
    SET search_path = analytics, etl, public, pg_temp;
