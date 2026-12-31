-- ============================================================================
-- Migration 098: Fix inventory.sp_adjustment negative delta CHECK constraint bug
--
-- Root Cause:
--   Migration 095 implemented inventory.sp_adjustment using a single
--   `INSERT INTO inventory.stock_balance (..., qty_stock, ...) VALUES (..., p_qty_delta, ...)
--    ON CONFLICT (warehouse_id, designator_id) DO UPDATE SET qty_stock = ... + p_qty_delta`.
--   In PostgreSQL, table CHECK constraints (`stock_balance_qty_non_negative`:
--   `CHECK (qty_stock >= 0)`) are evaluated on the candidate INSERT tuple BEFORE
--   ON CONFLICT conflict detection/resolution. Consequently, ANY call with
--   `p_qty_delta < 0` failed immediately with:
--   `new row for relation "stock_balance" violates check constraint "stock_balance_qty_non_negative"`
--   even when existing stock was sufficient.
--
-- Fix:
--   1. Reject `p_qty_delta IS NULL OR p_qty_delta = 0` explicitly.
--   2. When the locked `stock_balance` row exists (`IF FOUND`), validate
--      `v_current_stock + p_qty_delta >= 0` and execute a direct `UPDATE`
--      with `RETURNING qty_stock INTO v_qty_after`.
--   3. When the row does not exist (`ELSE`), reject `p_qty_delta < 0` and
--      execute `INSERT ... ON CONFLICT DO UPDATE ... RETURNING` only for
--      positive deltas (preserving insert-concurrency safety).
--   4. Preserve exact procedure signature and least-privilege grants
--      (REVOKE FROM PUBLIC, GRANT EXECUTE TO imam/mtms_app).
--
-- Rollback:
--   Restore the prior `CREATE OR REPLACE PROCEDURE inventory.sp_adjustment`
--   definition from `src/lib/db/migrations/095_tahap1_sp_atomicity_sequences_and_nte_cleanup.sql`
--   lines 839-887.
-- ============================================================================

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
    IF p_qty_delta IS NULL OR p_qty_delta = 0 THEN
        RAISE EXCEPTION 'qty_delta tidak boleh 0 atau NULL';
    END IF;

    SELECT qty_stock INTO v_current_stock
    FROM inventory.stock_balance
    WHERE warehouse_id = p_warehouse_id
      AND designator_id = p_designator_id
    FOR UPDATE;

    IF FOUND THEN
        IF v_current_stock + p_qty_delta < 0 THEN
            RAISE EXCEPTION 'Stok tidak mencukupi untuk adjustment: tersedia=%, delta=%',
                v_current_stock, p_qty_delta;
        END IF;

        UPDATE inventory.stock_balance
        SET qty_stock = qty_stock + p_qty_delta,
            updated_at = NOW()
        WHERE warehouse_id = p_warehouse_id
          AND designator_id = p_designator_id
        RETURNING qty_stock INTO v_qty_after;
    ELSE
        IF p_qty_delta < 0 THEN
            RAISE EXCEPTION 'Stok tidak mencukupi untuk adjustment negatif: warehouse=%, designator=%, delta=%',
                p_warehouse_id, p_designator_id, p_qty_delta;
        END IF;

        INSERT INTO inventory.stock_balance (warehouse_id, designator_id, qty_stock, updated_at)
        VALUES (p_warehouse_id, p_designator_id, p_qty_delta, NOW())
        ON CONFLICT (warehouse_id, designator_id)
        DO UPDATE SET
            qty_stock = inventory.stock_balance.qty_stock + p_qty_delta,
            updated_at = NOW()
        RETURNING qty_stock INTO v_qty_after;
    END IF;

    INSERT INTO inventory.stock_movement
        (warehouse_id, designator_id, movement_type, qty_delta, qty_after, reference_trx, notes, created_by)
    VALUES
        (p_warehouse_id, p_designator_id, 'adjustment', p_qty_delta, v_qty_after, p_reference, p_notes, p_created_by);
END;
$procedure$;

REVOKE ALL ON PROCEDURE inventory.sp_adjustment(integer, integer, integer, character varying, text, character varying) FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'imam') THEN
        EXECUTE 'GRANT EXECUTE ON PROCEDURE inventory.sp_adjustment(integer, integer, integer, character varying, text, character varying) TO imam';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mtms_app') THEN
        EXECUTE 'GRANT EXECUTE ON PROCEDURE inventory.sp_adjustment(integer, integer, integer, character varying, text, character varying) TO mtms_app';
    END IF;
END
$$;
