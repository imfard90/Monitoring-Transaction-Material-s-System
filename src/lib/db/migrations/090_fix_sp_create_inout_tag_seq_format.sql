-- Migration 090: Fix sp_create_inout_tag Sequence Formatting (Anti-Overflow)
-- Mengganti to_char(nextval(...), 'FM0000') menjadi lpad(nextval(...)::text, 4, '0')
-- agar nomor urut >= 10000 tidak berubah menjadi '####' dan memicu collision 23505.
-- Sekaligus memastikan ketepatan validasi integer qty sesuai tipe kolom inout_tag_items.qty.
--
-- Rollback (jika diperlukan):
--   Restore definisi inventory.sp_create_inout_tag dari Migration 089.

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
    v_header_id bigint;
    v_item jsonb;
    v_origin_code varchar;
    v_dest_code varchar;
    v_yymm varchar;
    v_seq varchar;
    v_clean_creator varchar;
    v_clean_vendor varchar;
    v_clean_req_id varchar;
    v_item_qty_num numeric;
    v_item_qty int;
    v_designator_id bigint;
BEGIN
    v_clean_creator := NULLIF(TRIM(p_created_by), '');
    v_clean_vendor := NULLIF(TRIM(p_vendor_name), '');
    v_clean_req_id := NULLIF(TRIM(p_request_id), '');

    -- 1. Validasi dasar input & integritas gudang
    IF p_from_wh_id IS NOT NULL AND p_to_wh_id IS NOT NULL AND p_from_wh_id = p_to_wh_id THEN
        RAISE EXCEPTION 'Gudang asal dan gudang tujuan tidak boleh sama.';
    END IF;

    IF p_items_json IS NULL
       OR jsonb_typeof(p_items_json) <> 'array'
       OR jsonb_array_length(p_items_json) = 0 THEN
        RAISE EXCEPTION 'Minimal satu material harus ditambahkan.';
    END IF;

    -- 2. Ambil kode gudang asal & tujuan (validasi eksistensi jika terisi)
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

    -- 3. Generate ID transaksi atomik menggunakan PostgreSQL SEQUENCE (WIB)
    -- lpad aman untuk angka >= 10000 (tidak overflow menjadi '####')
    v_yymm := to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Jakarta', 'YYMM');
    v_seq := lpad(nextval('inventory.inout_tag_seq')::text, 4, '0');

    p_id_trx := 'TRX-TAG-' || COALESCE(v_origin_code, 'WH') || '-' || COALESCE(v_dest_code, 'WH') || '-' || v_yymm || v_seq;

    -- 4. Insert Header (Audit: created_by diisi NIK pembuat atau nama vendor)
    INSERT INTO inventory.inout_tag_header (
        id_trx, from_wh_id, to_wh_id, request_id, end_status, created_by
    ) VALUES (
        p_id_trx, p_from_wh_id, p_to_wh_id, v_clean_req_id, 'requested', COALESCE(v_clean_creator, v_clean_vendor)
    ) RETURNING id INTO v_header_id;

    -- Catat tracking vendor jika diisi
    IF v_clean_vendor IS NOT NULL THEN
        INSERT INTO inventory.vendor_tracking (header_id, name_vendor, cost)
        VALUES (v_header_id, v_clean_vendor, p_cost);
    END IF;

    -- 5. Validasi dan insert item detail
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
            p_cost,
            COALESCE((v_item->>'action'), 'request')::inventory.enum_transaction,
            COALESCE(NULLIF(TRIM(v_item->>'action_id'), ''), '-')
        );
    END LOOP;
END;
$procedure$;
