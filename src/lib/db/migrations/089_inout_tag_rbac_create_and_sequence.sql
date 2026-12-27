-- Migration 089: InOut Tag RBAC Create Permission & Sequence-Based id_trx
-- Menutup celah otorisasi Create InOut Tag (RBAC) vs Update (SBAC) serta mengganti COUNT(*) + 1
-- dengan PostgreSQL SEQUENCE pada inventory.sp_create_inout_tag (AGENTS.md §1.1, §1.2, §1.4).
--
-- Rollback (jika diperlukan):
--   DELETE FROM auth.role_permissions rp
--   USING auth.permissions p
--   WHERE rp.permission_id = p.id AND p.permission_key = 'inout_tag:create';
--   DELETE FROM auth.permissions WHERE permission_key = 'inout_tag:create';
--   (Dan restore definisi inventory.sp_create_inout_tag dari Migration 047 bila perlu.)

-- ============================================================================
-- 1. Seed Permission Baru: inout_tag:create (Khusus Pejabat / RBAC)
-- ============================================================================
INSERT INTO auth.permissions (permission_key, module, description)
VALUES
    (
        'inout_tag:create',
        'LOGISTIK',
        'Membuat pengajuan InOut Tag baru (Transfer Material / Vendor)'
    )
ON CONFLICT (permission_key) DO UPDATE SET
    module = EXCLUDED.module,
    description = EXCLUDED.description;

UPDATE auth.permissions
SET description = 'Mengirim dan menerima transfer material InOut Tag (sesuai scope gudang)'
WHERE permission_key = 'inout_tag:transfer';

-- Berikan izin inout_tag:create HANYA ke role Pejabat (tidak untuk STAFF_GUDANG / TEKNISI / TL_SA)
INSERT INTO auth.role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM auth.roles r
JOIN auth.permissions p ON p.permission_key = 'inout_tag:create'
WHERE r.role_key IN ('PEJABAT_AREA', 'PEJABAT_REGIONAL', 'PEJABAT_BRANCH')
ON CONFLICT DO NOTHING;

-- ============================================================================
-- 2. Pastikan Sequence inventory.inout_tag_seq Aktif & Sinkron
-- ============================================================================
CREATE SEQUENCE IF NOT EXISTS inventory.inout_tag_seq
    START WITH 1
    INCREMENT BY 1
    NO CYCLE;

DO $$
DECLARE
    v_max_trx BIGINT;
    v_cur_seq BIGINT;
    v_target BIGINT;
BEGIN
    SELECT COALESCE(MAX((regexp_match(id_trx, '-\d{4}(\d+)$'))[1]::bigint), 0)
    INTO v_max_trx
    FROM inventory.inout_tag_header;

    SELECT last_value INTO v_cur_seq FROM inventory.inout_tag_seq;

    v_target := GREATEST(v_max_trx, COALESCE(v_cur_seq, 0), 1);
    PERFORM setval('inventory.inout_tag_seq', v_target, true);
END $$;

GRANT USAGE, SELECT ON SEQUENCE inventory.inout_tag_seq TO PUBLIC;

-- ============================================================================
-- 3. Perbarui inventory.sp_create_inout_tag (Sequence + Validasi Domain)
-- ============================================================================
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
    v_yymm := to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Jakarta', 'YYMM');
    v_seq := to_char(nextval('inventory.inout_tag_seq'), 'FM0000');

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
        v_item_qty := NULLIF(TRIM(v_item->>'qty'), '')::int;

        IF v_designator_id IS NULL OR v_designator_id <= 0 THEN
            RAISE EXCEPTION 'Material tidak valid.';
        END IF;

        IF v_item_qty IS NULL OR v_item_qty <= 0 THEN
            RAISE EXCEPTION 'Kuantitas material harus lebih besar dari 0.';
        END IF;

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
