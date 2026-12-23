-- ============================================================================
-- Migration: 088_fix_rekon_lensa_duplicates_and_constraints.sql
-- Description:
-- 1. Membersihkan duplikasi header rekon_used_header dan duplikasi item
--    rekon_used_list pada Rekon Lensa, memulihkan sisa stok Intech
--    (sap_out_items.qty_used), membuka kembali sap_out_header yang tertutup
--    dini ('close' -> 'intech'), dan mencatat jejak audit stock_movement.
-- 2. Menambahkan constraint/index UNIQUE pada inventory.rekon_used_header
--    (id_trx, id_pemakaian, dan wo_number WHERE wo_number IS NOT NULL).
-- 3. Memperketat inventory.sp_record_rekon_lensa_v2 agar mengunci
--    wo_lensa_header dan menolak duplikasi id_trx / id_pemakaian / wo_number.
-- 4. Memperkuat inventory.sp_rollback_rekon_lensa_by_pemakaian agar melakukan
--    loop ke seluruh header terkait id_pemakaian.
-- 5. Memperkuat inventory.sp_submit_rekon_intech agar menolak duplikasi
--    (sap_out_id, wo_number) sambil tetap mendukung FIFO split lintas SAP Out.
-- 6. Menyegarkan analytics.mv_wo_lensa_rekon_summary agar angka ringkasan sinkron.
-- ============================================================================

-- ============================================================================
-- 1. Sanitasi whitespace pada rekon_used_header dan rekon_used_list
-- ============================================================================
UPDATE inventory.rekon_used_header
SET id_trx = TRIM(id_trx),
    id_pemakaian = TRIM(id_pemakaian),
    wo_number = NULLIF(TRIM(wo_number), ''),
    nik_teknisi = NULLIF(TRIM(nik_teknisi), '')
WHERE (id_trx IS NOT NULL AND id_trx <> TRIM(id_trx))
   OR (id_pemakaian IS NOT NULL AND id_pemakaian <> TRIM(id_pemakaian))
   OR (wo_number IS NOT NULL AND wo_number <> TRIM(wo_number))
   OR (nik_teknisi IS NOT NULL AND nik_teknisi <> TRIM(nik_teknisi));

UPDATE inventory.rekon_used_list
SET out_sap = NULLIF(TRIM(out_sap), ''),
    designator_id = TRIM(designator_id)
WHERE (out_sap IS NOT NULL AND out_sap <> TRIM(out_sap))
   OR (designator_id IS NOT NULL AND designator_id <> TRIM(designator_id));

-- ============================================================================
-- 2. Pembersihan data duplikat Rekon Lensa & pemulihan Stock Intech (Idempoten)
-- ============================================================================
DO $$
DECLARE
    v_partial_cnt INT := 0;
    v_rec RECORD;
    v_material_id INT;
    v_sap_out_id BIGINT;
    v_warehouse_id INT;
    v_remaining NUMERIC;
    v_soi RECORD;
    v_restore NUMERIC;
    v_dup_count INT := 0;
BEGIN
    CREATE TEMP TABLE tmp_excess_rekon_list ON COMMIT DROP AS
    WITH wo_mats AS (
        SELECT wlh.pemakaian_id::text AS id_pemakaian,
               wll.material_id,
               SUM(wll.qty_pemakaian) AS wo_qty
        FROM inventory.wo_lensa_header wlh
        JOIN inventory.wo_lensa_list wll ON wll.header_id = wlh.id
        GROUP BY wlh.pemakaian_id::text, wll.material_id
    ),
    ruh_stats AS (
        SELECT id_pemakaian, COUNT(*) AS hdr_cnt
        FROM inventory.rekon_used_header
        GROUP BY id_pemakaian
    ),
    rul_ranked AS (
        SELECT ruh.id AS header_id,
               ruh.id_trx,
               ruh.id_pemakaian,
               ruh.wo_number,
               rs.hdr_cnt,
               rul.id AS list_id,
               rul.out_sap,
               rul.designator_id,
               rul.qty,
               SUM(rul.qty) OVER (
                   PARTITION BY ruh.id_pemakaian, rul.designator_id
                   ORDER BY ruh.id ASC, rul.id ASC
               ) AS running_qty,
               COALESCE(wm.wo_qty, 0) AS target_qty
        FROM inventory.rekon_used_header ruh
        JOIN ruh_stats rs ON rs.id_pemakaian = ruh.id_pemakaian
        JOIN inventory.rekon_used_list rul ON rul.rekon_used_id = ruh.id
        LEFT JOIN wo_mats wm
               ON wm.id_pemakaian = ruh.id_pemakaian
              AND wm.material_id = rul.designator_id
    ),
    anom_headers AS (
        SELECT DISTINCT header_id
        FROM rul_ranked
        WHERE hdr_cnt > 1 OR running_qty > target_qty
    )
    SELECT rr.*
    FROM rul_ranked rr
    WHERE rr.header_id IN (SELECT header_id FROM anom_headers)
      AND rr.running_qty > rr.target_qty;

    -- Pastikan tidak ada item yang terpotong sebagian (harus utuh per baris list)
    SELECT COUNT(*)
    INTO v_partial_cnt
    FROM tmp_excess_rekon_list
    WHERE (running_qty - qty) < target_qty;

    IF v_partial_cnt > 0 THEN
        RAISE EXCEPTION 'Ditemukan % baris rekon_used_list dengan selisih parsial, batalkan migrasi untuk audit manual.', v_partial_cnt;
    END IF;

    -- Pulihkan qty_used pada sap_out_items, buka kembali sap_out_header, dan catat audit trail
    FOR v_rec IN
        SELECT *
        FROM tmp_excess_rekon_list
        ORDER BY header_id DESC, list_id DESC
    LOOP
        SELECT id INTO v_material_id
        FROM inventory.materials
        WHERE code = v_rec.designator_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Material % tidak ditemukan saat cleanup rekon list %', v_rec.designator_id, v_rec.list_id;
        END IF;

        SELECT id, warehouse_id INTO v_sap_out_id, v_warehouse_id
        FROM inventory.sap_out_header
        WHERE sap_number = v_rec.out_sap
        FOR UPDATE;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'SAP Out % tidak ditemukan saat cleanup rekon list %', v_rec.out_sap, v_rec.list_id;
        END IF;

        v_remaining := v_rec.qty;

        FOR v_soi IN
            SELECT id, qty_req, COALESCE(qty_used, 0) AS qty_used
            FROM inventory.sap_out_items
            WHERE header_id = v_sap_out_id
              AND designator_id = v_material_id
              AND COALESCE(qty_used, 0) > 0
            ORDER BY id DESC
            FOR UPDATE
        LOOP
            EXIT WHEN v_remaining <= 0;

            v_restore := LEAST(v_remaining, v_soi.qty_used);
            UPDATE inventory.sap_out_items
            SET qty_used = qty_used - v_restore
            WHERE id = v_soi.id;

            v_remaining := v_remaining - v_restore;
        END LOOP;

        IF v_remaining > 0 THEN
            RAISE EXCEPTION 'Gagal memulihkan penuh qty % untuk SAP % material % (sisa %)',
                v_rec.qty, v_rec.out_sap, v_rec.designator_id, v_remaining;
        END IF;

        UPDATE inventory.sap_out_header
        SET end_status = 'intech'
        WHERE id = v_sap_out_id
          AND end_status = 'close'
          AND EXISTS (
              SELECT 1 FROM inventory.sap_out_items
              WHERE header_id = v_sap_out_id
                AND COALESCE(qty_used, 0) < qty_req
          );

        INSERT INTO inventory.stock_movement (
            warehouse_id, designator_id, movement_type, qty_delta, qty_after, reference_trx, notes, created_by
        ) VALUES (
            v_warehouse_id,
            v_material_id,
            'material_return_rekon',
            v_rec.qty::int,
            0,
            LEFT(v_rec.id_trx, 50),
            'Cleanup duplicate rekon lensa (Migration 088) - WO ' || COALESCE(v_rec.wo_number, '-'),
            'migration_088'
        );

        DELETE FROM inventory.rekon_used_list
        WHERE id = v_rec.list_id;
    END LOOP;

    -- Hapus header duplikat yang seluruh itemnya telah dibersihkan
    DELETE FROM inventory.rekon_used_header ruh
    WHERE NOT EXISTS (
        SELECT 1 FROM inventory.rekon_used_list rul
        WHERE rul.rekon_used_id = ruh.id
    );

    -- Verifikasi nol duplikasi sebelum pembuatan unique index
    SELECT COUNT(*) INTO v_dup_count
    FROM (
        SELECT id_pemakaian FROM inventory.rekon_used_header GROUP BY id_pemakaian HAVING COUNT(*) > 1
        UNION ALL
        SELECT wo_number FROM inventory.rekon_used_header WHERE wo_number IS NOT NULL GROUP BY wo_number HAVING COUNT(*) > 1
        UNION ALL
        SELECT id_trx FROM inventory.rekon_used_header GROUP BY id_trx HAVING COUNT(*) > 1
    ) d;

    IF v_dup_count > 0 THEN
        RAISE EXCEPTION 'Masih ditemukan % grup duplikasi pada inventory.rekon_used_header setelah cleanup.', v_dup_count;
    END IF;
END
$$;

-- ============================================================================
-- 3. Unique Indexes pada inventory.rekon_used_header
-- ============================================================================
CREATE UNIQUE INDEX IF NOT EXISTS uq_rekon_used_header_id_trx
    ON inventory.rekon_used_header (id_trx);

CREATE UNIQUE INDEX IF NOT EXISTS uq_rekon_used_header_id_pemakaian
    ON inventory.rekon_used_header (id_pemakaian);

CREATE UNIQUE INDEX IF NOT EXISTS uq_rekon_used_header_wo_number
    ON inventory.rekon_used_header (wo_number)
    WHERE wo_number IS NOT NULL;

-- ============================================================================
-- 4. Perkuat inventory.sp_record_rekon_lensa_v2
-- ============================================================================
CREATE OR REPLACE PROCEDURE inventory.sp_record_rekon_lensa_v2(
    p_id_trx VARCHAR,
    p_id_pemakaian VARCHAR,
    p_wo_number VARCHAR,
    p_wo_type VARCHAR,
    p_nik_teknisi VARCHAR,
    p_name_gudang VARCHAR,
    p_name_sa VARCHAR,
    p_notes TEXT,
    p_create_by VARCHAR,
    p_materials JSON
)
LANGUAGE plpgsql
AS $$
DECLARE
    v_clean_id_trx VARCHAR := TRIM(p_id_trx);
    v_clean_pemakaian_id VARCHAR := NULLIF(TRIM(p_id_pemakaian), '');
    v_clean_wo_number VARCHAR := NULLIF(TRIM(p_wo_number), '');
    v_clean_wo_type VARCHAR := NULLIF(TRIM(p_wo_type), '');
    v_clean_nik_teknisi VARCHAR := TRIM(p_nik_teknisi);
    v_clean_name_gudang VARCHAR := NULLIF(TRIM(p_name_gudang), '');
    v_clean_name_sa VARCHAR := NULLIF(TRIM(p_name_sa), '');
    v_clean_create_by VARCHAR := TRIM(p_create_by);
    v_pemakaian_bigint BIGINT;

    v_header_id BIGINT;
    v_material_id INT;
    v_sap_out_id BIGINT;
    v_warehouse_id INT;
    v_remaining_qty NUMERIC;
    v_item RECORD;
    v_deduct_qty NUMERIC;
    v_all_closed BOOLEAN;
    v_mat RECORD;
    v_clean_out_sap VARCHAR;
    v_clean_designator_id VARCHAR;
    v_mat_count INT := 0;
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

    -- Serialisasi konkurensi pada pemakaian / WO terkait sebelum cek duplikasi
    PERFORM pg_advisory_xact_lock(hashtext('rekon_lensa_pem:' || v_clean_pemakaian_id));
    IF v_clean_wo_number IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtext('rekon_wo:' || v_clean_wo_number));
    END IF;

    -- Lock baris wo_lensa_header terkait bila ada
    IF v_pemakaian_bigint IS NOT NULL OR v_clean_wo_number IS NOT NULL THEN
        PERFORM 1
        FROM inventory.wo_lensa_header
        WHERE (v_pemakaian_bigint IS NOT NULL AND pemakaian_id = v_pemakaian_bigint)
           OR (v_clean_wo_number IS NOT NULL AND wo_number = v_clean_wo_number)
        FOR UPDATE;
    END IF;

    -- 1. Tolak duplikasi id_trx, id_pemakaian, maupun wo_number (mencegah item dobel atau header ganda)
    IF EXISTS (
        SELECT 1 FROM inventory.rekon_used_header
        WHERE id_trx = v_clean_id_trx
    ) THEN
        RAISE EXCEPTION 'id_trx % sudah tercatat di rekon_used_header.', v_clean_id_trx;
    END IF;

    IF EXISTS (
        SELECT 1 FROM inventory.rekon_used_header
        WHERE id_pemakaian = v_clean_pemakaian_id
    ) THEN
        RAISE EXCEPTION 'Pemakaian ID % (WO %) sudah pernah direkonsiliasi.',
            v_clean_pemakaian_id, COALESCE(v_clean_wo_number, '-');
    END IF;

    IF v_clean_wo_number IS NOT NULL AND EXISTS (
        SELECT 1 FROM inventory.rekon_used_header
        WHERE wo_number = v_clean_wo_number
    ) THEN
        RAISE EXCEPTION 'WO Number % sudah pernah direkonsiliasi di Rekon Lensa.', v_clean_wo_number;
    END IF;

    IF v_clean_wo_number IS NOT NULL AND EXISTS (
        SELECT 1 FROM inventory.transaction_used_header
        WHERE wo_number = v_clean_wo_number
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

    -- Loop through materials JSON array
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
        v_remaining_qty := v_mat.qty;

        IF COALESCE(v_remaining_qty, 0) <= 0 THEN
            RAISE EXCEPTION 'QTY material % harus lebih dari 0.', COALESCE(v_clean_designator_id, '-');
        END IF;

        -- 2. Get material ID from code
        SELECT id INTO v_material_id
        FROM inventory.materials
        WHERE code = v_clean_designator_id;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Material dengan code % tidak ditemukan.', v_clean_designator_id;
        END IF;

        -- 3. Insert into rekon_used_list
        INSERT INTO inventory.rekon_used_list (
            rekon_used_id, out_sap, designator_id, qty, unit_price
        ) VALUES (
            v_header_id, v_clean_out_sap, v_clean_designator_id, v_mat.qty, v_mat.unit_price
        );

        -- 4. Find sap_out_header
        SELECT id, warehouse_id INTO v_sap_out_id, v_warehouse_id
        FROM inventory.sap_out_header
        WHERE sap_number = v_clean_out_sap;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'SAP Out dengan nomor % tidak ditemukan.', v_clean_out_sap;
        END IF;

        -- 5. FIFO logic to deduct from sap_out_items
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
            RAISE EXCEPTION 'QTY Used melebihi sisa QTY Request di SAP Out % untuk material %', v_clean_out_sap, v_clean_designator_id;
        END IF;

        -- 6. Call sp_record_material_used (for audit movement)
        CALL inventory.sp_record_material_used(
            v_warehouse_id,
            v_material_id,
            v_mat.qty::int,
            LEFT(v_clean_id_trx, 50),
            p_notes,
            v_clean_create_by
        );

        -- 7. Check if auto-close is needed for sap_out_header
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

    -- 8. Atomic update to wo_lensa_header: mark rekon_check = TRUE via strict pemakaian_id matching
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
$$;

-- ============================================================================
-- 5. Perkuat inventory.sp_rollback_rekon_lensa_by_pemakaian (Loop semua header)
-- ============================================================================
CREATE OR REPLACE PROCEDURE inventory.sp_rollback_rekon_lensa_by_pemakaian(
    p_pemakaian_id VARCHAR,
    p_notes TEXT DEFAULT NULL,
    p_created_by VARCHAR DEFAULT 'system'
)
LANGUAGE plpgsql
AS $$
DECLARE
    v_clean_pemakaian_id VARCHAR := NULLIF(TRIM(p_pemakaian_id), '');
    v_rekon_hdr RECORD;
    v_wo_number VARCHAR;
    v_mat RECORD;
    v_material_id INT;
    v_sap_out_id BIGINT;
    v_warehouse_id INT;
    v_remaining_to_restore NUMERIC;
    v_soi RECORD;
    v_restore_qty NUMERIC;
    v_wo_header_id BIGINT;
BEGIN
    IF v_clean_pemakaian_id IS NULL THEN
        RAISE EXCEPTION 'pemakaian_id tidak boleh kosong untuk rollback rekon.';
    END IF;

    -- 1. Loop semua header di rekon_used_header yang cocok dengan pemakaian_id
    FOR v_rekon_hdr IN
        SELECT id, id_trx, wo_number
        FROM inventory.rekon_used_header
        WHERE TRIM(id_pemakaian) = v_clean_pemakaian_id
        ORDER BY id ASC
        FOR UPDATE
    LOOP
        v_wo_number := COALESCE(v_wo_number, v_rekon_hdr.wo_number);

        FOR v_mat IN
            SELECT id, out_sap, designator_id, qty, unit_price
            FROM inventory.rekon_used_list
            WHERE rekon_used_id = v_rekon_hdr.id
            ORDER BY id ASC
            FOR UPDATE
        LOOP
            SELECT id INTO v_material_id
            FROM inventory.materials
            WHERE code = TRIM(v_mat.designator_id);

            SELECT id, warehouse_id INTO v_sap_out_id, v_warehouse_id
            FROM inventory.sap_out_header
            WHERE sap_number = TRIM(v_mat.out_sap);

            IF v_sap_out_id IS NOT NULL AND v_material_id IS NOT NULL THEN
                v_remaining_to_restore := v_mat.qty;
                FOR v_soi IN
                    SELECT id, qty_req, COALESCE(qty_used, 0) AS qty_used
                    FROM inventory.sap_out_items
                    WHERE header_id = v_sap_out_id
                      AND designator_id = v_material_id
                      AND COALESCE(qty_used, 0) > 0
                    ORDER BY id DESC
                    FOR UPDATE
                LOOP
                    IF v_remaining_to_restore <= 0 THEN
                        EXIT;
                    END IF;
                    v_restore_qty := LEAST(v_remaining_to_restore, v_soi.qty_used);
                    UPDATE inventory.sap_out_items
                    SET qty_used = qty_used - v_restore_qty
                    WHERE id = v_soi.id;
                    v_remaining_to_restore := v_remaining_to_restore - v_restore_qty;
                END LOOP;

                UPDATE inventory.sap_out_header
                SET end_status = 'intech'
                WHERE id = v_sap_out_id AND end_status = 'close';

                INSERT INTO inventory.stock_movement (
                    warehouse_id, designator_id, movement_type, qty_delta, qty_after, reference_trx, notes, created_by
                ) VALUES (
                    v_warehouse_id,
                    v_material_id,
                    'material_return_rekon',
                    v_mat.qty::int,
                    0,
                    LEFT(COALESCE(v_rekon_hdr.id_trx, v_clean_pemakaian_id), 50),
                    COALESCE(p_notes, 'Rollback Rekon Rejected WO'),
                    COALESCE(p_created_by, 'system')
                );
            END IF;
        END LOOP;

        DELETE FROM inventory.rekon_used_list WHERE rekon_used_id = v_rekon_hdr.id;
        DELETE FROM inventory.rekon_used_header WHERE id = v_rekon_hdr.id;
    END LOOP;

    -- 2. Clean up wo_lensa_header and wo_lensa_list
    IF v_clean_pemakaian_id ~ '^\d+$' THEN
        SELECT id, wo_number INTO v_wo_header_id, v_wo_number
        FROM inventory.wo_lensa_header
        WHERE pemakaian_id = v_clean_pemakaian_id::bigint
        FOR UPDATE;

        IF FOUND THEN
            DELETE FROM inventory.wo_lensa_list WHERE header_id = v_wo_header_id;
            DELETE FROM inventory.wo_lensa_header WHERE id = v_wo_header_id;
        END IF;
    END IF;

    -- 3. Self-heal other headers that share the same wo_number but are NOT reconciled
    IF v_wo_number IS NOT NULL THEN
        UPDATE inventory.wo_lensa_header wlh
        SET rekon_check = FALSE
        WHERE wlh.wo_number = v_wo_number
          AND wlh.rekon_check IS TRUE
          AND NOT EXISTS (
              SELECT 1
              FROM inventory.rekon_used_header ruh
              WHERE TRIM(ruh.id_pemakaian) = wlh.pemakaian_id::text
          );
    END IF;
END;
$$;

REVOKE EXECUTE ON PROCEDURE inventory.sp_rollback_rekon_lensa_by_pemakaian(VARCHAR, TEXT, VARCHAR) FROM PUBLIC;

-- ============================================================================
-- 6. Perkuat inventory.sp_submit_rekon_intech (tolak duplikasi same sap_out_id)
-- ============================================================================
CREATE OR REPLACE PROCEDURE inventory.sp_submit_rekon_intech(
    p_id_trx VARCHAR,
    p_nik VARCHAR,
    p_sap_out_id VARCHAR,
    p_wo_number VARCHAR,
    p_wo_type VARCHAR,
    p_name_sa VARCHAR,
    p_name_wh VARCHAR,
    p_created_by VARCHAR,
    p_items JSONB
)
LANGUAGE plpgsql
AS $$
DECLARE
    v_clean_id_trx VARCHAR := TRIM(p_id_trx);
    v_clean_nik VARCHAR := TRIM(p_nik);
    v_clean_wo_number VARCHAR := TRIM(p_wo_number);
    v_clean_name_sa VARCHAR := NULLIF(TRIM(p_name_sa), '');
    v_clean_name_wh VARCHAR := NULLIF(TRIM(p_name_wh), '');
    v_clean_created_by VARCHAR := TRIM(p_created_by);

    v_header_id BIGINT;
    v_warehouse_id INT;
    v_item RECORD;
    v_all_closed BOOLEAN;
    v_existing_header RECORD;
    v_sap_out_id_bigint BIGINT;
    v_wo_type inventory.enum_wo_type;
BEGIN
    v_sap_out_id_bigint := TRIM(p_sap_out_id)::bigint;

    IF p_wo_type IS NULL OR TRIM(p_wo_type) = '' THEN
        RAISE EXCEPTION 'WO Type tidak boleh kosong';
    END IF;

    IF v_clean_wo_number IS NULL OR v_clean_wo_number = '' THEN
        RAISE EXCEPTION 'WO Number tidak boleh kosong';
    END IF;

    v_wo_type := LOWER(TRIM(REPLACE(p_wo_type, ' ', '_')))::inventory.enum_wo_type;

    -- Serialisasi per (sap_out_id, wo_number) dan cek duplikasi id_trx serta WO pada SAP Out yang sama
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

    -- Lock SAP Out header row and fetch warehouse_id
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
        IF COALESCE(v_item.qty, 0) <= 0 THEN
            RAISE EXCEPTION 'Qty untuk sap_out_item_id % harus lebih dari 0', v_item.sap_out_item_id;
        END IF;

        PERFORM 1 FROM inventory.sap_out_items
        WHERE id = v_item.sap_out_item_id
        FOR UPDATE;

        IF NOT EXISTS (
            SELECT 1 FROM inventory.sap_out_items
            WHERE id = v_item.sap_out_item_id
              AND v_item.qty <= (qty_req - COALESCE(qty_used, 0))
        ) THEN
            RAISE EXCEPTION 'Qty % melebihi sisa untuk sap_out_item_id %',
                v_item.qty, v_item.sap_out_item_id;
        END IF;

        INSERT INTO inventory.transaction_used_item (
            used_id, designator_id, qty, notes
        )
        VALUES (
            v_header_id, v_item.designator_id, v_item.qty, NULLIF(TRIM(v_item.notes), '')
        );

        UPDATE inventory.sap_out_items
        SET qty_used = COALESCE(qty_used, 0) + v_item.qty
        WHERE id = v_item.sap_out_item_id;

        CALL inventory.sp_record_material_used(
            v_warehouse_id,
            v_item.designator_id,
            v_item.qty::int,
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
$$;

-- ============================================================================
-- 7. Sinkronisasi Materialized View ringkasan Rekon Lensa
-- ============================================================================
REFRESH MATERIALIZED VIEW analytics.mv_wo_lensa_rekon_summary;
