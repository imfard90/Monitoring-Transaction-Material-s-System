-- =============================================================================
-- Migration 097: Tahap 3 — Strict Data Type Standardization & Schema Constraints
-- =============================================================================
-- 1. Standardize all inventory/reference quantities to INTEGER (int4) and
--    all nominal/price columns to NUMERIC(12,2):
--      - inventory.materials.price: numeric(15,2) -> NUMERIC(12,2) + CHECK >= 0
--      - inventory.out_lensa_ref_list.{qty_req, qty_approve}: numeric(10,2) -> INTEGER
--      - inventory.out_lensa_ref_list_archive.{qty_req, qty_approve}: numeric(10,2) -> INTEGER
--      - inventory.rekon_used_list.qty: numeric(10,2) -> INTEGER + CHECK (qty > 0)
--      - Add CHECK (qty > 0) on return_material_items, wo_lensa_list;
--        CHECK >= 0 on out_lensa_ref_list.
-- 2. Replace generic VARCHAR(UNBOUNDED) & mismatched FK widths:
--      - inventory.rekon_used_header: bounded varchars, wo_type -> enum_wo_type,
--        numeric id_pemakaian CHECK, backfill warehouse_id FK -> mas_wh(id),
--        FK nik_teknisi -> hr.technicians(nik).
--      - inventory.rekon_used_list: out_sap VARCHAR(50) + FK -> sap_out_header(sap_number),
--        designator_id VARCHAR(100).
--      - inventory.return_material_header / items & stock_policy:
--        warehouse_id / designator_id int8 -> INTEGER (int4) matching master PKs + FKs + CHECK.
--      - inventory.transaction_used_header: widen wo_number VARCHAR(100), name_sa/name_wh VARCHAR(50),
--        id_trx NOT NULL + UNIQUE.
--      - inventory.sap_out_header: widen name_sa VARCHAR(50), warehouse_id NOT NULL.
--      - inventory.mas_wh: name VARCHAR(50) + UNIQUE; inventory.materials.code NOT NULL.
--      - inventory.out_lensa_ref_header & wo_lensa_header: tighten over-wide varchar(255) fields.
--      - hr.employees: nik NOT NULL, FK branch_id -> hr.branches(id), status CHECK.
--      - nte_inventory.log_transaction_{header,items}: match address/SN bounded lengths.
--      - public.data_kpro: 6 float8 coordinate columns -> NUMERIC(10,7); tighten product fields.
--      - Drop unused empty etl.staging_data_rfc_material_raw table.
-- 3. Update affected SPs & cleanly recreate analytics Materialized Views.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. Drop dependent Materialized Views & RLS policies temporarily
-- ---------------------------------------------------------------------------
DROP MATERIALIZED VIEW IF EXISTS analytics.mv_wo_lensa_rekon_summary;
DROP MATERIALIZED VIEW IF EXISTS analytics.mv_out_sap_lensa_summary;
DROP MATERIALIZED VIEW IF EXISTS analytics.mv_kpro_rekon_summary;

DROP POLICY IF EXISTS inventory_wh_scoped_select ON inventory.return_material_header;
DROP POLICY IF EXISTS inventory_write_all ON inventory.return_material_header;
DROP POLICY IF EXISTS inventory_wh_scoped_select ON inventory.stock_policy;
DROP POLICY IF EXISTS inventory_write_all ON inventory.stock_policy;

-- ---------------------------------------------------------------------------
-- 2. Standardize nominal -> NUMERIC(12,2) and qty -> INTEGER
-- ---------------------------------------------------------------------------
ALTER TABLE inventory.materials
    ALTER COLUMN price TYPE NUMERIC(12,2),
    ALTER COLUMN code SET NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.materials'::regclass
          AND conname = 'chk_materials_price_non_negative'
    ) THEN
        ALTER TABLE inventory.materials
            ADD CONSTRAINT chk_materials_price_non_negative
            CHECK (price IS NULL OR price >= 0);
    END IF;
END $$;

ALTER TABLE inventory.out_lensa_ref_list
    ALTER COLUMN qty_req TYPE INTEGER USING ROUND(qty_req)::integer,
    ALTER COLUMN qty_approve TYPE INTEGER USING ROUND(qty_approve)::integer;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.out_lensa_ref_list'::regclass
          AND conname = 'chk_out_lensa_ref_list_qty_non_negative'
    ) THEN
        ALTER TABLE inventory.out_lensa_ref_list
            ADD CONSTRAINT chk_out_lensa_ref_list_qty_non_negative
            CHECK ((qty_req IS NULL OR qty_req >= 0) AND (qty_approve IS NULL OR qty_approve >= 0));
    END IF;
END $$;

ALTER TABLE inventory.out_lensa_ref_list_archive
    ALTER COLUMN qty_req TYPE INTEGER USING ROUND(qty_req)::integer,
    ALTER COLUMN qty_approve TYPE INTEGER USING ROUND(qty_approve)::integer;

ALTER TABLE inventory.rekon_used_list
    ALTER COLUMN qty TYPE INTEGER USING ROUND(qty)::integer;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.rekon_used_list'::regclass
          AND conname = 'chk_rekon_used_list_qty_positive'
    ) THEN
        ALTER TABLE inventory.rekon_used_list
            ADD CONSTRAINT chk_rekon_used_list_qty_positive
            CHECK (qty > 0);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.return_material_items'::regclass
          AND conname = 'chk_return_material_items_qty_positive'
    ) THEN
        ALTER TABLE inventory.return_material_items
            ADD CONSTRAINT chk_return_material_items_qty_positive
            CHECK (qty > 0);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.wo_lensa_list'::regclass
          AND conname = 'chk_wo_lensa_list_qty_positive'
    ) THEN
        ALTER TABLE inventory.wo_lensa_list
            ADD CONSTRAINT chk_wo_lensa_list_qty_positive
            CHECK (qty_pemakaian IS NULL OR qty_pemakaian > 0);
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Tighten inventory.rekon_used_header & inventory.rekon_used_list
-- ---------------------------------------------------------------------------
ALTER TABLE inventory.rekon_used_header
    ADD COLUMN IF NOT EXISTS warehouse_id INTEGER;

UPDATE inventory.rekon_used_header ruh
SET warehouse_id = COALESCE(
    (
        SELECT wa.warehouse_id
        FROM inventory.warehouse_alias wa
        WHERE ruh.name_gudang IS NOT NULL
          AND LOWER(TRIM(wa.alias_name)) = LOWER(TRIM(ruh.name_gudang))
        ORDER BY wa.id ASC
        LIMIT 1
    ),
    (
        SELECT mw.id
        FROM inventory.mas_wh mw
        WHERE ruh.name_gudang IS NOT NULL
          AND LOWER(TRIM(mw.name)) = LOWER(TRIM(ruh.name_gudang))
        LIMIT 1
    ),
    (
        SELECT soh.warehouse_id
        FROM inventory.rekon_used_list rul
        JOIN inventory.sap_out_header soh ON soh.sap_number = TRIM(rul.out_sap)
        WHERE rul.rekon_used_id = ruh.id
        ORDER BY rul.id ASC
        LIMIT 1
    )
)
WHERE ruh.warehouse_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_rekon_used_header_warehouse_id
    ON inventory.rekon_used_header (warehouse_id);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.rekon_used_header'::regclass
          AND conname = 'fk_rekon_used_header_warehouse'
    ) THEN
        ALTER TABLE inventory.rekon_used_header
            ADD CONSTRAINT fk_rekon_used_header_warehouse
            FOREIGN KEY (warehouse_id) REFERENCES inventory.mas_wh(id) ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.rekon_used_header'::regclass
          AND conname = 'fk_rekon_used_header_nik_teknisi'
    ) THEN
        ALTER TABLE inventory.rekon_used_header
            ADD CONSTRAINT fk_rekon_used_header_nik_teknisi
            FOREIGN KEY (nik_teknisi) REFERENCES hr.technicians(nik) ON UPDATE CASCADE ON DELETE RESTRICT;
    END IF;
END $$;

ALTER TABLE inventory.rekon_used_header
    ALTER COLUMN id_trx TYPE VARCHAR(100),
    ALTER COLUMN id_pemakaian TYPE VARCHAR(30),
    ALTER COLUMN wo_number TYPE VARCHAR(100),
    ALTER COLUMN wo_type TYPE inventory.enum_wo_type
        USING LOWER(TRIM(REPLACE(wo_type, ' ', '_')))::inventory.enum_wo_type,
    ALTER COLUMN wo_type SET NOT NULL,
    ALTER COLUMN name_gudang TYPE VARCHAR(50),
    ALTER COLUMN name_sa TYPE VARCHAR(50),
    ALTER COLUMN create_by TYPE VARCHAR(50);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.rekon_used_header'::regclass
          AND conname = 'chk_rekon_used_header_id_pemakaian_numeric'
    ) THEN
        ALTER TABLE inventory.rekon_used_header
            ADD CONSTRAINT chk_rekon_used_header_id_pemakaian_numeric
            CHECK (id_pemakaian ~ '^[0-9]+$');
    END IF;
END $$;

ALTER TABLE inventory.rekon_used_list
    ALTER COLUMN out_sap TYPE VARCHAR(50),
    ALTER COLUMN designator_id TYPE VARCHAR(100);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.rekon_used_list'::regclass
          AND conname = 'fk_rekon_used_list_out_sap'
    ) THEN
        ALTER TABLE inventory.rekon_used_list
            ADD CONSTRAINT fk_rekon_used_list_out_sap
            FOREIGN KEY (out_sap) REFERENCES inventory.sap_out_header(sap_number)
            ON UPDATE CASCADE ON DELETE RESTRICT;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Align int4/int8 FKs, identifier capacities, UNIQUE/NOT NULL, & CHECKs
-- ---------------------------------------------------------------------------
ALTER TABLE inventory.mas_wh
    ALTER COLUMN name TYPE VARCHAR(50);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.mas_wh'::regclass
          AND conname = 'uq_mas_wh_name'
    ) THEN
        ALTER TABLE inventory.mas_wh
            ADD CONSTRAINT uq_mas_wh_name UNIQUE (name);
    END IF;
END $$;

ALTER TABLE inventory.sap_out_header
    ALTER COLUMN name_sa TYPE VARCHAR(50),
    ALTER COLUMN warehouse_id SET NOT NULL;

ALTER TABLE inventory.transaction_used_header
    ALTER COLUMN wo_number TYPE VARCHAR(100),
    ALTER COLUMN name_sa TYPE VARCHAR(50),
    ALTER COLUMN name_wh TYPE VARCHAR(50),
    ALTER COLUMN id_trx SET NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.transaction_used_header'::regclass
          AND conname = 'uq_transaction_used_header_id_trx'
    ) THEN
        ALTER TABLE inventory.transaction_used_header
            ADD CONSTRAINT uq_transaction_used_header_id_trx UNIQUE (id_trx);
    END IF;
END $$;

-- Align return_material_* & stock_policy foreign keys to integer (int4)
ALTER TABLE inventory.return_material_header
    ALTER COLUMN warehouse_id TYPE INTEGER USING warehouse_id::integer;

ALTER TABLE inventory.return_material_items
    ALTER COLUMN designator_id TYPE INTEGER USING designator_id::integer;

CREATE INDEX IF NOT EXISTS idx_return_material_items_designator_id
    ON inventory.return_material_items (designator_id);

ALTER TABLE inventory.stock_policy
    ALTER COLUMN warehouse_id TYPE INTEGER USING warehouse_id::integer,
    ALTER COLUMN designator_id TYPE INTEGER USING designator_id::integer;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.return_material_header'::regclass
          AND conname = 'fk_return_material_header_warehouse'
    ) THEN
        ALTER TABLE inventory.return_material_header
            ADD CONSTRAINT fk_return_material_header_warehouse
            FOREIGN KEY (warehouse_id) REFERENCES inventory.mas_wh(id) ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.return_material_header'::regclass
          AND conname = 'fk_return_material_header_nik_teknisi'
    ) THEN
        ALTER TABLE inventory.return_material_header
            ADD CONSTRAINT fk_return_material_header_nik_teknisi
            FOREIGN KEY (nik_teknisi) REFERENCES hr.technicians(nik) ON UPDATE CASCADE ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.return_material_items'::regclass
          AND conname = 'fk_return_material_items_designator'
    ) THEN
        ALTER TABLE inventory.return_material_items
            ADD CONSTRAINT fk_return_material_items_designator
            FOREIGN KEY (designator_id) REFERENCES inventory.materials(id) ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.stock_policy'::regclass
          AND conname = 'fk_stock_policy_warehouse'
    ) THEN
        ALTER TABLE inventory.stock_policy
            ADD CONSTRAINT fk_stock_policy_warehouse
            FOREIGN KEY (warehouse_id) REFERENCES inventory.mas_wh(id) ON DELETE CASCADE;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.stock_policy'::regclass
          AND conname = 'fk_stock_policy_designator'
    ) THEN
        ALTER TABLE inventory.stock_policy
            ADD CONSTRAINT fk_stock_policy_designator
            FOREIGN KEY (designator_id) REFERENCES inventory.materials(id) ON DELETE CASCADE;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.stock_policy'::regclass
          AND conname = 'chk_stock_policy_bounds'
    ) THEN
        ALTER TABLE inventory.stock_policy
            ADD CONSTRAINT chk_stock_policy_bounds
            CHECK (min_qty >= 0 AND max_qty >= 0 AND (max_qty = 0 OR max_qty >= min_qty));
    END IF;
END $$;

-- Restore exact RLS policies on return_material_header & stock_policy
CREATE POLICY inventory_wh_scoped_select ON inventory.return_material_header
    FOR SELECT TO mtms_app
    USING (inventory.rls_can_access_warehouse(warehouse_id));

CREATE POLICY inventory_write_all ON inventory.return_material_header
    FOR ALL TO mtms_app
    USING (inventory.rls_can_access_warehouse(warehouse_id))
    WITH CHECK (inventory.rls_can_access_warehouse(warehouse_id));

CREATE POLICY inventory_wh_scoped_select ON inventory.stock_policy
    FOR SELECT TO mtms_app
    USING (inventory.rls_can_access_warehouse(warehouse_id));

CREATE POLICY inventory_write_all ON inventory.stock_policy
    FOR ALL TO mtms_app
    USING (inventory.rls_can_access_warehouse(warehouse_id))
    WITH CHECK (inventory.rls_can_access_warehouse(warehouse_id));

-- Tighten Lensa ref header over-wide varchar(255) columns
ALTER TABLE inventory.out_lensa_ref_header
    ALTER COLUMN project_id TYPE VARCHAR(100),
    ALTER COLUMN mitra TYPE VARCHAR(100),
    ALTER COLUMN tgl_entry TYPE VARCHAR(50),
    ALTER COLUMN nama_gudang TYPE VARCHAR(50),
    ALTER COLUMN regional TYPE VARCHAR(30),
    ALTER COLUMN reservation_id_sap TYPE VARCHAR(50),
    ALTER COLUMN scraped_by_username TYPE VARCHAR(50),
    ALTER COLUMN gi_number TYPE VARCHAR(50),
    ALTER COLUMN status_proses TYPE VARCHAR(30);

ALTER TABLE inventory.wo_lensa_header
    ALTER COLUMN nama_gudang TYPE VARCHAR(50),
    ALTER COLUMN type TYPE VARCHAR(30);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'inventory.wo_lensa_header'::regclass
          AND conname = 'chk_wo_lensa_header_type'
    ) THEN
        ALTER TABLE inventory.wo_lensa_header
            ADD CONSTRAINT chk_wo_lensa_header_type
            CHECK (type IS NULL OR type IN ('assurance', 'provisioning'));
    END IF;
END $$;

-- Harden hr.employees
ALTER TABLE hr.employees
    ALTER COLUMN nik SET NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'hr.employees'::regclass
          AND conname = 'fk_employees_branch'
    ) THEN
        ALTER TABLE hr.employees
            ADD CONSTRAINT fk_employees_branch
            FOREIGN KEY (branch_id) REFERENCES hr.branches(id) ON DELETE SET NULL;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'hr.employees'::regclass
          AND conname = 'chk_employees_status'
    ) THEN
        ALTER TABLE hr.employees
            ADD CONSTRAINT chk_employees_status
            CHECK (status IS NULL OR status IN ('ACTIVE', 'INACTIVE'));
    END IF;
END $$;

-- Tighten NTE log generic unbounded varchar columns
ALTER TABLE nte_inventory.log_transaction_header
    ALTER COLUMN asal TYPE VARCHAR(50),
    ALTER COLUMN tujuan TYPE VARCHAR(50);

ALTER TABLE nte_inventory.log_transaction_items
    ALTER COLUMN serial_number TYPE VARCHAR(100),
    ALTER COLUMN item_description TYPE VARCHAR(100);

-- Tighten public.data_kpro coordinates (float8 -> NUMERIC(10,7)) and bounded strings
ALTER TABLE public.data_kpro
    ALTER COLUMN latitude_ins TYPE NUMERIC(10,7) USING ROUND(latitude_ins::numeric, 7),
    ALTER COLUMN longitude_ins TYPE NUMERIC(10,7) USING ROUND(longitude_ins::numeric, 7),
    ALTER COLUMN long_inst_ut TYPE NUMERIC(10,7) USING ROUND(long_inst_ut::numeric, 7),
    ALTER COLUMN lat_inst_ut TYPE NUMERIC(10,7) USING ROUND(lat_inst_ut::numeric, 7),
    ALTER COLUMN long_retag_ut TYPE NUMERIC(10,7) USING ROUND(long_retag_ut::numeric, 7),
    ALTER COLUMN lat_retag_ut TYPE NUMERIC(10,7) USING ROUND(lat_retag_ut::numeric, 7),
    ALTER COLUMN product TYPE VARCHAR(100),
    ALTER COLUMN jenis_product TYPE VARCHAR(50);

-- Drop unused empty legacy staging table
DROP TABLE IF EXISTS etl.staging_data_rfc_material_raw;

-- ---------------------------------------------------------------------------
-- 5. Update Stored Procedures & Functions to align strictly with new types
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION etl.fn_safe_cast_coord(val text)
RETURNS NUMERIC(10,7)
LANGUAGE plpgsql
IMMUTABLE
AS $function$
DECLARE
    v_clean TEXT;
    v_num   NUMERIC;
BEGIN
    IF val IS NULL THEN
        RETURN NULL;
    END IF;
    v_clean := TRIM(REPLACE(val, ',', '.'));
    IF v_clean IN ('', '-', 'null', 'NULL', 'None') THEN
        RETURN NULL;
    END IF;
    IF v_clean ~ '^[-+]?[0-9]*\.?[0-9]+([eE][-+]?[0-9]+)?$' THEN
        v_num := ROUND(v_clean::NUMERIC, 7);
        IF ABS(v_num) < 1000 THEN
            RETURN v_num::NUMERIC(10,7);
        END IF;
    END IF;
    RETURN NULL;
EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
END;
$function$;

CREATE OR REPLACE PROCEDURE etl.sp_process_kpro_staging(
    IN p_job_id bigint,
    OUT p_total_staging integer,
    OUT p_compwork_upserted integer,
    OUT p_error_count integer
)
LANGUAGE plpgsql
AS $procedure$
BEGIN
    p_error_count := 0;

    SELECT COUNT(*) INTO p_total_staging
    FROM etl.staging_data_kpro_raw
    WHERE job_id = p_job_id;

    IF p_total_staging = 0 THEN
        p_compwork_upserted := 0;
        RETURN;
    END IF;

    WITH filtered_raw AS (
        SELECT raw_data
        FROM etl.staging_data_kpro_raw
        WHERE job_id = p_job_id
          AND raw_data IS NOT NULL
          AND UPPER(TRIM(COALESCE(raw_data ->> 'STATUS', ''))) = 'COMPWORK'
    ),
    sanitized AS (
        SELECT
            UPPER(TRIM(raw_data ->> 'WONUM'))::VARCHAR(15) AS wonum,
            NULLIF(TRIM(raw_data ->> 'CRMORDERTYPE'), '')::VARCHAR(10) AS crmordertype,
            NULLIF(TRIM(raw_data ->> 'SCORDERNO'), '') AS scorderno,
            NULLIF(TRIM(raw_data ->> 'SERVICENUM'), '') AS servicenum,
            NULLIF(TRIM(raw_data ->> 'NCLI'), '') AS ncli,
            NULLIF(TRIM(raw_data ->> 'FLAG_ORDER'), '') AS flag_order,
            etl.fn_safe_cast_smallint(raw_data ->> 'REGIONAL_BARU') AS regional_baru,
            NULLIF(TRIM(raw_data ->> 'DISTRICT_BARU'), '') AS district_baru,
            NULLIF(TRIM(raw_data ->> 'DATEL_BARU'), '') AS datel_baru,
            UPPER(NULLIF(TRIM(raw_data ->> 'STO'), ''))::VARCHAR(5) AS sto,
            NULLIF(TRIM(raw_data ->> 'REGIONAL_LAMA'), '') AS regional_lama,
            NULLIF(TRIM(raw_data ->> 'DISTRICT_LAMA'), '') AS district_lama,
            NULLIF(TRIM(raw_data ->> 'DATEL_LAMA'), '') AS datel_lama,
            NULLIF(TRIM(raw_data ->> 'PACKAGE_NAME'), '') AS package_name,
            NULLIF(TRIM(raw_data ->> 'PRODUCT'), '')::VARCHAR(100) AS product,
            NULLIF(TRIM(raw_data ->> 'JENIS_PRODUCT'), '')::VARCHAR(50) AS jenis_product,
            NULLIF(TRIM(raw_data ->> 'CUSTOMER_NAME'), '') AS customer_name,
            NULLIF(TRIM(raw_data ->> 'CUSTOMER_ADDRESS'), '') AS customer_address,
            NULLIF(TRIM(raw_data ->> 'NO_HP'), '') AS no_hp,

            etl.fn_safe_cast_coord(raw_data ->> 'LATITUDE_INS') AS latitude_ins,
            etl.fn_safe_cast_coord(raw_data ->> 'LONGITUDE_INS') AS longitude_ins,

            etl.fn_safe_cast_timestamptz(raw_data ->> 'DATECREATED') AS datecreated,
            etl.fn_safe_cast_timestamptz(raw_data ->> 'TGL_MANJA') AS tgl_manja,
            etl.fn_safe_cast_timestamptz(raw_data ->> 'ACTSTART') AS actstart,
            etl.fn_safe_cast_timestamptz(raw_data ->> 'SCHEDULE_LABOR') AS schedule_labor,
            etl.fn_safe_cast_timestamptz(raw_data ->> 'STATUSDATE') AS statusdate,
            etl.fn_safe_cast_timestamptz(raw_data ->> 'TANGGAL_APPROVAL') AS tanggal_approval,

            NULLIF(TRIM(raw_data ->> 'STATUS_SURVEY'), '') AS status_survey,
            NULLIF(TRIM(raw_data ->> 'STATUS_TASK'), '') AS status_task,
            'COMPWORK'::VARCHAR(50) AS status,
            NULLIF(TRIM(raw_data ->> 'STATUS_APPROVAL'), '') AS status_approval,
            NULLIF(TRIM(raw_data ->> 'STATUS_ODP'), '') AS status_odp,
            NULLIF(TRIM(raw_data ->> 'DESC_TASK'), '') AS desc_task,
            NULLIF(TRIM(raw_data ->> 'ENGINEERMEMO'), '') AS engineermemo,
            NULLIF(TRIM(raw_data ->> 'CATATAN_TEKNISI'), '') AS catatan_teknisi,
            NULLIF(TRIM(raw_data ->> 'KETERANGAN_PI'), '') AS keterangan_pi,
            NULLIF(TRIM(raw_data ->> 'ENGINEERMEMO_AKHIR'), '') AS engineermemo_akhir,

            NULLIF(TRIM(raw_data ->> 'AMCREW'), '') AS amcrew,
            NULLIF(TRIM(raw_data ->> 'LABORCODE'), '') AS laborcode,
            NULLIF(TRIM(raw_data ->> 'LABORNAME'), '') AS laborname,
            NULLIF(TRIM(raw_data ->> 'CHIEF_CODE'), '') AS chief_code,
            NULLIF(TRIM(raw_data ->> 'CHIEF_NAME'), '') AS chief_name,
            NULLIF(TRIM(raw_data ->> 'OWNERGROUP'), '') AS ownergroup,
            NULLIF(TRIM(raw_data ->> 'ERRORCODE'), '') AS errorcode,
            NULLIF(TRIM(raw_data ->> 'SUBERRORCODE'), '') AS suberrorcode,
            NULLIF(TRIM(raw_data ->> 'ERRORCODE_AKHIR'), '') AS errorcode_akhir,
            NULLIF(TRIM(raw_data ->> 'SUBERRORCODE_AKHIR'), '') AS suberrorcode_akhir,
            NULLIF(TRIM(raw_data ->> 'MEASUREMENT'), '')::VARCHAR(10) AS measurement,
            NULLIF(TRIM(raw_data ->> 'ODP_NAME'), '') AS odp_name,
            NULLIF(TRIM(raw_data ->> 'ODP_NAME_UT'), '') AS odp_name_ut,
            NULLIF(TRIM(raw_data ->> 'NEW_RESERVATIONID'), '') AS new_reservationid,
            NULLIF(TRIM(raw_data ->> 'TIKET_ID'), '') AS tiket_id,
            NULLIF(TRIM(raw_data ->> 'FLAG_WSA'), '') AS flag_wsa,
            NULLIF(TRIM(raw_data ->> 'FLAG_PDA'), '') AS flag_pda,
            NULLIF(TRIM(raw_data ->> 'HOMEPASSID'), '') AS homepassid,

            etl.fn_safe_cast_timestamptz(raw_data ->> 'TGL_PI_AWAL') AS tgl_pi_awal,
            etl.fn_safe_cast_timestamptz(raw_data ->> 'TGL_PI_AKHIR') AS tgl_pi_akhir,
            etl.fn_safe_cast_timestamptz(raw_data ->> 'TGL_FALLOUT_AWAL') AS tgl_fallout_awal,
            etl.fn_safe_cast_timestamptz(raw_data ->> 'TGL_FALLOUT_AKHIR') AS tgl_fallout_akhir,
            NULLIF(TRIM(raw_data ->> 'TERRITORY_TIF'), '') AS territory_tif,
            NULLIF(TRIM(raw_data ->> 'DISTRICT_TIF'), '') AS district_tif,

            etl.fn_safe_cast_coord(raw_data ->> 'LONG_INST_UT') AS long_inst_ut,
            etl.fn_safe_cast_coord(raw_data ->> 'LAT_INST_UT') AS lat_inst_ut,
            etl.fn_safe_cast_coord(raw_data ->> 'LONG_RETAG_UT') AS long_retag_ut,
            etl.fn_safe_cast_coord(raw_data ->> 'LAT_RETAG_UT') AS lat_retag_ut
        FROM filtered_raw
        WHERE raw_data ->> 'WONUM' IS NOT NULL
          AND TRIM(raw_data ->> 'WONUM') != ''
    )
    INSERT INTO public.data_kpro (
        wonum, crmordertype, scorderno, servicenum, ncli, flag_order,
        regional_baru, district_baru, datel_baru, sto,
        regional_lama, district_lama, datel_lama,
        package_name, product, jenis_product, customer_name, customer_address, no_hp,
        latitude_ins, longitude_ins, datecreated, tgl_manja, actstart, schedule_labor,
        statusdate, tanggal_approval, status_survey, status_task, status,
        status_approval, status_odp, desc_task, engineermemo, catatan_teknisi,
        keterangan_pi, engineermemo_akhir,
        amcrew, laborcode, laborname, chief_code, chief_name, ownergroup,
        errorcode, suberrorcode, errorcode_akhir, suberrorcode_akhir,
        measurement, odp_name, odp_name_ut, new_reservationid, tiket_id,
        flag_wsa, flag_pda, homepassid,
        tgl_pi_awal, tgl_pi_akhir, tgl_fallout_awal, tgl_fallout_akhir,
        territory_tif, district_tif, long_inst_ut, lat_inst_ut, long_retag_ut, lat_retag_ut,
        created_at, updated_at
    )
    SELECT
        s.wonum, s.crmordertype, s.scorderno, s.servicenum, s.ncli, s.flag_order,
        s.regional_baru, s.district_baru, s.datel_baru, s.sto,
        s.regional_lama, s.district_lama, s.datel_lama,
        s.package_name, s.product, s.jenis_product, s.customer_name, s.customer_address, s.no_hp,
        s.latitude_ins, s.longitude_ins, s.datecreated, s.tgl_manja, s.actstart, s.schedule_labor,
        s.statusdate, s.tanggal_approval, s.status_survey, s.status_task, s.status,
        s.status_approval, s.status_odp, s.desc_task, s.engineermemo, s.catatan_teknisi,
        s.keterangan_pi, s.engineermemo_akhir,
        s.amcrew, s.laborcode, s.laborname, s.chief_code, s.chief_name, s.ownergroup,
        s.errorcode, s.suberrorcode, s.errorcode_akhir, s.suberrorcode_akhir,
        s.measurement, s.odp_name, s.odp_name_ut, s.new_reservationid, s.tiket_id,
        s.flag_wsa, s.flag_pda, s.homepassid,
        s.tgl_pi_awal, s.tgl_pi_akhir, s.tgl_fallout_awal, s.tgl_fallout_akhir,
        s.territory_tif, s.district_tif, s.long_inst_ut, s.lat_inst_ut, s.long_retag_ut, s.lat_retag_ut,
        NOW(), NOW()
    FROM sanitized s
    ON CONFLICT (wonum) DO UPDATE SET
        crmordertype = EXCLUDED.crmordertype,
        scorderno = EXCLUDED.scorderno,
        servicenum = EXCLUDED.servicenum,
        ncli = EXCLUDED.ncli,
        flag_order = EXCLUDED.flag_order,
        regional_baru = EXCLUDED.regional_baru,
        district_baru = EXCLUDED.district_baru,
        datel_baru = EXCLUDED.datel_baru,
        sto = EXCLUDED.sto,
        regional_lama = EXCLUDED.regional_lama,
        district_lama = EXCLUDED.district_lama,
        datel_lama = EXCLUDED.datel_lama,
        package_name = EXCLUDED.package_name,
        product = EXCLUDED.product,
        jenis_product = EXCLUDED.jenis_product,
        customer_name = EXCLUDED.customer_name,
        customer_address = EXCLUDED.customer_address,
        no_hp = EXCLUDED.no_hp,
        latitude_ins = EXCLUDED.latitude_ins,
        longitude_ins = EXCLUDED.longitude_ins,
        datecreated = EXCLUDED.datecreated,
        tgl_manja = EXCLUDED.tgl_manja,
        actstart = EXCLUDED.actstart,
        schedule_labor = EXCLUDED.schedule_labor,
        statusdate = EXCLUDED.statusdate,
        tanggal_approval = EXCLUDED.tanggal_approval,
        status_survey = EXCLUDED.status_survey,
        status_task = EXCLUDED.status_task,
        status = EXCLUDED.status,
        status_approval = EXCLUDED.status_approval,
        status_odp = EXCLUDED.status_odp,
        desc_task = EXCLUDED.desc_task,
        engineermemo = EXCLUDED.engineermemo,
        catatan_teknisi = EXCLUDED.catatan_teknisi,
        keterangan_pi = EXCLUDED.keterangan_pi,
        engineermemo_akhir = EXCLUDED.engineermemo_akhir,
        amcrew = EXCLUDED.amcrew,
        laborcode = EXCLUDED.laborcode,
        laborname = EXCLUDED.laborname,
        chief_code = EXCLUDED.chief_code,
        chief_name = EXCLUDED.chief_name,
        ownergroup = EXCLUDED.ownergroup,
        errorcode = EXCLUDED.errorcode,
        suberrorcode = EXCLUDED.suberrorcode,
        errorcode_akhir = EXCLUDED.errorcode_akhir,
        suberrorcode_akhir = EXCLUDED.suberrorcode_akhir,
        measurement = EXCLUDED.measurement,
        odp_name = EXCLUDED.odp_name,
        odp_name_ut = EXCLUDED.odp_name_ut,
        new_reservationid = EXCLUDED.new_reservationid,
        tiket_id = EXCLUDED.tiket_id,
        flag_wsa = EXCLUDED.flag_wsa,
        flag_pda = EXCLUDED.flag_pda,
        homepassid = EXCLUDED.homepassid,
        tgl_pi_awal = EXCLUDED.tgl_pi_awal,
        tgl_pi_akhir = EXCLUDED.tgl_pi_akhir,
        tgl_fallout_awal = EXCLUDED.tgl_fallout_awal,
        tgl_fallout_akhir = EXCLUDED.tgl_fallout_akhir,
        territory_tif = EXCLUDED.territory_tif,
        district_tif = EXCLUDED.district_tif,
        long_inst_ut = EXCLUDED.long_inst_ut,
        lat_inst_ut = EXCLUDED.lat_inst_ut,
        long_retag_ut = EXCLUDED.long_retag_ut,
        lat_retag_ut = EXCLUDED.lat_retag_ut,
        updated_at = NOW();

    GET DIAGNOSTICS p_compwork_upserted = ROW_COUNT;

    DELETE FROM etl.staging_data_kpro_raw
    WHERE job_id = p_job_id;

    UPDATE etl.import_jobs
    SET
        status = 'COMPLETED',
        total_rows = p_total_staging,
        processed_rows = p_total_staging,
        success_rows = p_compwork_upserted,
        error_rows = p_error_count,
        finished_at = clock_timestamp()
    WHERE id = p_job_id;

    INSERT INTO etl.upload_logs (table_name, last_updated_at, updated_by, created_at)
    VALUES ('data_kpro', NOW(), 1, NOW());

    DELETE FROM etl.import_jobs
    WHERE finished_at < NOW() - INTERVAL '90 days'
      AND status <> 'FAILED';

    DELETE FROM etl.upload_logs
    WHERE created_at < NOW() - INTERVAL '90 days';
END;
$procedure$;

CREATE OR REPLACE PROCEDURE inventory.sp_process_stg_out_lensa(
    IN p_batch_id uuid,
    OUT p_processed_count integer,
    OUT p_error_count integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'inventory', 'etl', 'public', 'pg_temp'
AS $procedure$
DECLARE
    v_total_raw INT;
BEGIN
    p_processed_count := 0;
    p_error_count := 0;

    SELECT COUNT(*) INTO v_total_raw
    FROM etl.stg_out_lensa_raw
    WHERE batch_id = p_batch_id AND status = 'PENDING';

    IF v_total_raw = 0 THEN
        RETURN;
    END IF;

    CREATE TEMPORARY TABLE tmp_stg_out_headers ON COMMIT DROP AS
    WITH unnested_elements AS (
        SELECT
            s.id AS stg_id,
            s.regional AS stg_regional,
            elem
        FROM etl.stg_out_lensa_raw s,
             jsonb_array_elements(
                 CASE
                     WHEN jsonb_typeof(s.raw_payload) = 'array' THEN s.raw_payload
                     ELSE jsonb_build_array(s.raw_payload)
                 END
             ) AS elem
        WHERE s.batch_id = p_batch_id AND s.status = 'PENDING'
    )
    SELECT
        stg_id,
        TRIM(elem->>'reservation_id') AS reservation_id,
        NULLIF(TRIM(elem->>'tgl_entry'), '') AS tgl_entry,
        COALESCE(
            NULLIF(TRIM(elem->>'formatted_date'), '')::DATE,
            CASE
                WHEN elem->>'tgl_entry' ~ '^\d{4}-\d{2}-\d{2}' THEN (elem->>'tgl_entry')::DATE
                WHEN elem->>'tgl_entry' ~ '^\d{2}-\d{2}-\d{4}' THEN to_date(SUBSTRING(elem->>'tgl_entry' FROM 1 FOR 10), 'DD-MM-YYYY')
                ELSE CURRENT_DATE
            END
        ) AS formatted_date,
        NULLIF(TRIM(elem->>'nama_gudang'), '') AS nama_gudang,
        COALESCE(NULLIF(TRIM(elem->>'regional'), ''), stg_regional, 'REGIONAL-5') AS regional,
        NULLIF(TRIM(elem->>'project_id'), '') AS project_id,
        NULLIF(TRIM(elem->>'mitra'), '') AS mitra,
        NULLIF(TRIM(elem->>'nik_pemakai'), '') AS nik_pemakai,
        NULLIF(TRIM(elem->>'reservation_id_sap'), '') AS reservation_id_sap,
        NULLIF(TRIM(elem->>'scraped_by_username'), '') AS scraped_by_username,
        NULLIF(TRIM(elem->>'gi_number'), '') AS gi_number,
        NULLIF(TRIM(elem->>'status_proses'), '') AS status_proses,
        elem->'items' AS items_payload
    FROM unnested_elements
    WHERE NULLIF(TRIM(elem->>'reservation_id'), '') IS NOT NULL;

    INSERT INTO inventory.unmapped_alias_log (alias_type, raw_value, source_system, regional)
    SELECT DISTINCT 'WAREHOUSE', t.nama_gudang, 'LENSA_OUT', t.regional
    FROM tmp_stg_out_headers t
    WHERE t.nama_gudang IS NOT NULL
      AND NOT EXISTS (
          SELECT 1 FROM inventory.warehouse_alias wa
          WHERE LOWER(TRIM(wa.alias_name)) = LOWER(TRIM(t.nama_gudang))
      )
    ON CONFLICT DO NOTHING;

    CREATE TEMPORARY TABLE tmp_upserted_out_headers (
        id UUID,
        reservation_id VARCHAR(100)
    ) ON COMMIT DROP;

    WITH ranked_headers AS (
        SELECT *,
               ROW_NUMBER() OVER (PARTITION BY reservation_id ORDER BY formatted_date DESC, tgl_entry DESC) AS rn
        FROM tmp_stg_out_headers
    ),
    dedup_headers AS (
        SELECT * FROM ranked_headers WHERE rn = 1
    ),
    headers_to_upsert AS (
        SELECT
            dh.*,
            COALESCE(wa.warehouse_id, existing.warehouse_id) AS resolved_warehouse_id,
            COALESCE(wa.canonical_name, dh.nama_gudang, existing.nama_gudang) AS resolved_nama_gudang,
            (
                dh.formatted_date <= '2026-10-31'::DATE
                OR EXISTS (
                    SELECT 1 FROM inventory.sap_out_header soh
                    WHERE (dh.gi_number IS NOT NULL AND TRIM(soh.sap_number) = dh.gi_number)
                       OR (TRIM(soh.request_id) = dh.reservation_id)
                )
            ) AS is_sap_out_check
        FROM dedup_headers dh
        LEFT JOIN inventory.out_lensa_ref_header existing
          ON existing.reservation_id = dh.reservation_id
        LEFT JOIN LATERAL (
            SELECT w.warehouse_id, mw.name AS canonical_name
            FROM inventory.warehouse_alias w
            JOIN inventory.mas_wh mw ON mw.id = w.warehouse_id
            WHERE dh.nama_gudang IS NOT NULL
              AND LOWER(TRIM(w.alias_name)) = LOWER(TRIM(dh.nama_gudang))
              AND (w.regional = dh.regional OR w.regional = 'REGIONAL-5')
            ORDER BY (w.regional = dh.regional) DESC, w.id ASC
            LIMIT 1
        ) wa ON TRUE
        WHERE COALESCE(wa.warehouse_id, existing.warehouse_id) IS NOT NULL
    ),
    upserted_rows AS (
        INSERT INTO inventory.out_lensa_ref_header (
            reservation_id,
            tgl_entry,
            formatted_date,
            nama_gudang,
            warehouse_id,
            regional,
            project_id,
            mitra,
            nik_pemakai,
            reservation_id_sap,
            scraped_by_username,
            gi_number,
            status_proses,
            sap_out_check,
            created_at,
            updated_at
        )
        SELECT
            h.reservation_id,
            LEFT(h.tgl_entry, 50),
            h.formatted_date,
            LEFT(h.resolved_nama_gudang, 50),
            h.resolved_warehouse_id,
            LEFT(h.regional, 30),
            LEFT(h.project_id, 100),
            LEFT(h.mitra, 100),
            LEFT(h.nik_pemakai, 20),
            LEFT(h.reservation_id_sap, 50),
            LEFT(h.scraped_by_username, 50),
            LEFT(h.gi_number, 50),
            LEFT(h.status_proses, 30),
            h.is_sap_out_check,
            NOW(),
            NOW()
        FROM headers_to_upsert h
        ON CONFLICT (reservation_id) DO UPDATE SET
            tgl_entry = COALESCE(EXCLUDED.tgl_entry, inventory.out_lensa_ref_header.tgl_entry),
            formatted_date = CASE
                WHEN inventory.out_lensa_ref_header.formatted_date IS NOT NULL
                 AND EXCLUDED.tgl_entry IS NULL
                    THEN inventory.out_lensa_ref_header.formatted_date
                ELSE COALESCE(EXCLUDED.formatted_date, inventory.out_lensa_ref_header.formatted_date)
            END,
            nama_gudang = COALESCE(EXCLUDED.nama_gudang, inventory.out_lensa_ref_header.nama_gudang),
            warehouse_id = COALESCE(EXCLUDED.warehouse_id, inventory.out_lensa_ref_header.warehouse_id),
            regional = COALESCE(EXCLUDED.regional, inventory.out_lensa_ref_header.regional),
            project_id = COALESCE(EXCLUDED.project_id, inventory.out_lensa_ref_header.project_id),
            mitra = COALESCE(EXCLUDED.mitra, inventory.out_lensa_ref_header.mitra),
            nik_pemakai = COALESCE(EXCLUDED.nik_pemakai, inventory.out_lensa_ref_header.nik_pemakai),
            reservation_id_sap = COALESCE(EXCLUDED.reservation_id_sap, inventory.out_lensa_ref_header.reservation_id_sap),
            scraped_by_username = COALESCE(EXCLUDED.scraped_by_username, inventory.out_lensa_ref_header.scraped_by_username),
            gi_number = COALESCE(EXCLUDED.gi_number, inventory.out_lensa_ref_header.gi_number),
            status_proses = COALESCE(EXCLUDED.status_proses, inventory.out_lensa_ref_header.status_proses),
            sap_out_check = CASE
                WHEN inventory.out_lensa_ref_header.sap_out_check = TRUE THEN TRUE
                ELSE EXCLUDED.sap_out_check
            END,
            updated_at = NOW()
        RETURNING id, reservation_id
    )
    INSERT INTO tmp_upserted_out_headers (id, reservation_id)
    SELECT id, reservation_id FROM upserted_rows;

    GET DIAGNOSTICS p_processed_count = ROW_COUNT;

    IF EXISTS (
        SELECT 1 FROM tmp_stg_out_headers
        WHERE items_payload IS NOT NULL
          AND jsonb_typeof(items_payload) = 'array'
          AND jsonb_array_length(items_payload) > 0
    ) THEN
        DELETE FROM inventory.out_lensa_ref_list
        WHERE header_id IN (
            SELECT u.id
            FROM tmp_upserted_out_headers u
            JOIN tmp_stg_out_headers s ON s.reservation_id = u.reservation_id
            WHERE s.items_payload IS NOT NULL AND jsonb_typeof(s.items_payload) = 'array'
        );

        WITH unnested_items AS (
            SELECT
                u.id AS header_id,
                item_elem
            FROM tmp_upserted_out_headers u
            JOIN tmp_stg_out_headers s ON s.reservation_id = u.reservation_id,
                 jsonb_array_elements(s.items_payload) AS item_elem
            WHERE s.items_payload IS NOT NULL AND jsonb_typeof(s.items_payload) = 'array'
        )
        INSERT INTO inventory.out_lensa_ref_list (
            header_id,
            material_id,
            material_desc,
            qty_req,
            qty_approve,
            created_at
        )
        SELECT
            ui.header_id,
            COALESCE(
                ma.material_code,
                NULLIF(TRIM(COALESCE(ui.item_elem->>'material_id', ui.item_elem->>'ID MATERIAL')), '')
            ),
            NULLIF(TRIM(COALESCE(ui.item_elem->>'material_desc', ui.item_elem->>'NAMA MATERIAL')), ''),
            ROUND(NULLIF(REGEXP_REPLACE(COALESCE(
                NULLIF(TRIM(ui.item_elem->>'qty_req'), ''),
                NULLIF(TRIM(ui.item_elem->>'QTY REQUEST'), ''),
                NULLIF(TRIM(ui.item_elem->>'QTY REQ PR'), ''),
                NULLIF(TRIM(ui.item_elem->>'QTY'), ''),
                ''
            )::text, '[^0-9.]', '', 'g'), '')::NUMERIC)::INTEGER,
            COALESCE(ROUND(NULLIF(REGEXP_REPLACE(COALESCE(
                NULLIF(TRIM(ui.item_elem->>'qty_approve'), ''),
                NULLIF(TRIM(ui.item_elem->>'QTY APPROVE'), ''),
                NULLIF(TRIM(ui.item_elem->>'QTY ACCEPTED'), ''),
                NULLIF(TRIM(ui.item_elem->>'QTY'), ''),
                '0'
            )::text, '[^0-9.]', '', 'g'), '')::NUMERIC)::INTEGER, 0),
            NOW()
        FROM unnested_items ui
        LEFT JOIN LATERAL (
            SELECT m.material_code
            FROM inventory.material_alias m
            WHERE LOWER(TRIM(m.raw_material_name)) = LOWER(TRIM(COALESCE(ui.item_elem->>'material_desc', ui.item_elem->>'NAMA MATERIAL', '')))
            ORDER BY m.id ASC
            LIMIT 1
        ) ma ON TRUE;
    END IF;

    UPDATE etl.stg_out_lensa_raw
    SET status = 'PROCESSED', processed_at = NOW()
    WHERE batch_id = p_batch_id;

    DELETE FROM etl.stg_out_lensa_raw
    WHERE status = 'PROCESSED' AND created_at < NOW() - INTERVAL '90 days';

EXCEPTION WHEN OTHERS THEN
    p_error_count := 1;
    UPDATE etl.stg_out_lensa_raw
    SET status = 'FAILED', error_message = SQLERRM, processed_at = NOW()
    WHERE batch_id = p_batch_id;
    RAISE WARNING '[ELT-OUT-LENSA] Batch % failed: %', p_batch_id, SQLERRM;
END;
$procedure$;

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
    v_clean_id_trx       VARCHAR(100) := TRIM(p_id_trx);
    v_clean_pemakaian_id VARCHAR(30) := NULLIF(TRIM(p_id_pemakaian), '');
    v_clean_wo_number    VARCHAR(100) := NULLIF(TRIM(p_wo_number), '');
    v_clean_wo_type_txt  VARCHAR(50) := NULLIF(LOWER(TRIM(REPLACE(p_wo_type, ' ', '_'))), '');
    v_wo_type            inventory.enum_wo_type;
    v_clean_nik_teknisi  VARCHAR(20) := TRIM(p_nik_teknisi);
    v_clean_name_gudang  VARCHAR(50) := NULLIF(TRIM(p_name_gudang), '');
    v_clean_name_sa      VARCHAR(50) := NULLIF(TRIM(p_name_sa), '');
    v_clean_create_by    VARCHAR(50) := TRIM(p_create_by);
    v_pemakaian_bigint   BIGINT;

    v_header_id           BIGINT;
    v_header_wh_id        INT;
    v_first_out_sap       VARCHAR(50);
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
    v_clean_out_sap       VARCHAR(50);
    v_clean_designator_id VARCHAR(100);
    v_mat_count           INT := 0;
BEGIN
    IF v_clean_id_trx IS NULL OR v_clean_id_trx = '' THEN
        RAISE EXCEPTION 'id_trx wajib diisi.';
    END IF;

    IF v_clean_pemakaian_id IS NULL THEN
        RAISE EXCEPTION 'id_pemakaian wajib diisi.';
    END IF;

    IF v_clean_wo_type_txt IS NULL THEN
        RAISE EXCEPTION 'wo_type wajib diisi.';
    END IF;

    IF v_clean_wo_type_txt = 'provisioning' THEN
        v_clean_wo_type_txt := 'psb';
    END IF;
    v_wo_type := v_clean_wo_type_txt::inventory.enum_wo_type;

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

    -- Resolve canonical warehouse_id via DB alias lookup or fallback to first SAP Out warehouse
    SELECT COALESCE(
        (
            SELECT wa.warehouse_id
            FROM inventory.warehouse_alias wa
            WHERE v_clean_name_gudang IS NOT NULL
              AND LOWER(TRIM(wa.alias_name)) = LOWER(TRIM(v_clean_name_gudang))
            ORDER BY wa.id ASC
            LIMIT 1
        ),
        (
            SELECT mw.id
            FROM inventory.mas_wh mw
            WHERE v_clean_name_gudang IS NOT NULL
              AND LOWER(TRIM(mw.name)) = LOWER(TRIM(v_clean_name_gudang))
            LIMIT 1
        )
    ) INTO v_header_wh_id;

    IF v_header_wh_id IS NULL AND p_materials IS NOT NULL THEN
        SELECT NULLIF(TRIM(out_sap), '') INTO v_first_out_sap
        FROM json_populate_recordset(null::record, p_materials) AS (out_sap VARCHAR)
        LIMIT 1;
        IF v_first_out_sap IS NOT NULL THEN
            SELECT warehouse_id INTO v_header_wh_id
            FROM inventory.sap_out_header
            WHERE sap_number = v_first_out_sap
            LIMIT 1;
        END IF;
    END IF;

    INSERT INTO inventory.rekon_used_header (
        id_trx, id_pemakaian, wo_number, wo_type, nik_teknisi, name_gudang, warehouse_id, name_sa, notes, create_by
    ) VALUES (
        v_clean_id_trx,
        v_clean_pemakaian_id,
        v_clean_wo_number,
        v_wo_type,
        v_clean_nik_teknisi,
        v_clean_name_gudang,
        v_header_wh_id,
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

CREATE OR REPLACE PROCEDURE inventory.sp_rollback_rekon_lensa_by_pemakaian(
    IN p_pemakaian_id character varying,
    IN p_notes text DEFAULT NULL::text,
    IN p_created_by character varying DEFAULT 'system'::character varying
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_clean_pemakaian_id VARCHAR(30) := NULLIF(TRIM(p_pemakaian_id), '');
    v_rekon_hdr RECORD;
    v_wo_number VARCHAR(100);
    v_mat RECORD;
    v_material_id INT;
    v_sap_out_id BIGINT;
    v_warehouse_id INT;
    v_remaining_to_restore INT;
    v_soi RECORD;
    v_restore_qty INT;
    v_wo_header_id BIGINT;
BEGIN
    IF v_clean_pemakaian_id IS NULL THEN
        RAISE EXCEPTION 'pemakaian_id tidak boleh kosong untuk rollback rekon.';
    END IF;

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
                    v_mat.qty,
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
$procedure$;

-- ---------------------------------------------------------------------------
-- 6. Recreate analytics Materialized Views, indexes, & grants + refresh
-- ---------------------------------------------------------------------------
CREATE MATERIALIZED VIEW analytics.mv_out_sap_lensa_summary AS
SELECT
    olh.formatted_date AS tgl,
    COALESCE(wh.id, 0) AS warehouse_id,
    COALESCE(wh.name, olh.nama_gudang, 'UNKNOWN'::character varying) AS warehouse_name,
    COALESCE(olh.nama_gudang, 'UNKNOWN'::character varying) AS nama_gudang,
    COALESCE(b.service_area, 'UNKNOWN'::character varying) AS service_area,
    COUNT(olh.id)::integer AS total_out_lensa,
    COUNT(
        CASE
            WHEN olh.sap_out_check IS TRUE OR soh_gi.id IS NOT NULL OR soh_res.id IS NOT NULL THEN 1
            ELSE NULL::integer
        END
    )::integer AS total_matched_sap,
    COUNT(
        CASE
            WHEN olh.sap_out_check IS FALSE AND soh_gi.id IS NULL AND soh_res.id IS NULL THEN 1
            ELSE NULL::integer
        END
    )::integer AS total_unmatched_sap,
    COUNT(CASE WHEN soh_gi.id IS NOT NULL THEN 1 ELSE NULL::integer END)::integer AS match_by_gi,
    COUNT(CASE WHEN soh_res.id IS NOT NULL THEN 1 ELSE NULL::integer END)::integer AS match_by_reservasi,
    ROUND(
        (
            COUNT(
                CASE
                    WHEN olh.sap_out_check IS TRUE OR soh_gi.id IS NOT NULL OR soh_res.id IS NOT NULL THEN 1
                    ELSE NULL::integer
                END
            )::numeric / NULLIF(COUNT(olh.id), 0)::numeric
        ) * 100::numeric,
        2
    ) AS persentase_kecocokan,
    NOW() AS refreshed_at
FROM inventory.out_lensa_ref_header olh
LEFT JOIN inventory.mas_wh wh ON wh.id = olh.warehouse_id
LEFT JOIN hr.technicians t ON t.nik::text = olh.nik_pemakai::text
LEFT JOIN hr.branches b ON b.id = t.branch_id
LEFT JOIN inventory.sap_out_header soh_gi
    ON NULLIF(TRIM(BOTH FROM olh.gi_number), '') IS NOT NULL
   AND soh_gi.sap_number::text = TRIM(BOTH FROM olh.gi_number)
LEFT JOIN inventory.sap_out_header soh_res
    ON NULLIF(TRIM(BOTH FROM olh.reservation_id), '') IS NOT NULL
   AND (
       soh_res.request_id::text = TRIM(BOTH FROM olh.reservation_id)
       OR soh_res.id_reservasi::text = TRIM(BOTH FROM olh.reservation_id)
   )
WHERE olh.formatted_date IS NOT NULL
GROUP BY
    olh.formatted_date,
    COALESCE(wh.id, 0),
    COALESCE(wh.name, olh.nama_gudang, 'UNKNOWN'::character varying),
    COALESCE(olh.nama_gudang, 'UNKNOWN'::character varying),
    COALESCE(b.service_area, 'UNKNOWN'::character varying);

CREATE UNIQUE INDEX idx_mv_out_sap_lensa_summary_uid
    ON analytics.mv_out_sap_lensa_summary USING btree (tgl, nama_gudang, service_area);
CREATE INDEX idx_mv_out_sap_lensa_summary_lookup
    ON analytics.mv_out_sap_lensa_summary USING btree (tgl DESC, warehouse_id, service_area);

CREATE MATERIALIZED VIEW analytics.mv_wo_lensa_rekon_summary AS
WITH rl_agg AS (
    SELECT
        rekon_used_list.rekon_used_id,
        rekon_used_list.designator_id,
        SUM(rekon_used_list.qty)::numeric AS total_qty
    FROM inventory.rekon_used_list
    GROUP BY rekon_used_list.rekon_used_id, rekon_used_list.designator_id
),
wo_items_agg AS (
    SELECT
        wl.header_id,
        COUNT(wl.id) AS total_items,
        SUM(wl.qty_pemakaian) AS total_qty_req,
        COALESCE(SUM(rl.total_qty), 0::numeric) AS total_qty_used,
        COUNT(
            CASE
                WHEN rl.total_qty IS NOT NULL AND rl.total_qty = wl.qty_pemakaian::numeric THEN 1
                ELSE NULL::integer
            END
        ) AS items_exact_match,
        COUNT(
            CASE
                WHEN rl.total_qty IS NULL OR rl.total_qty <> wl.qty_pemakaian::numeric THEN 1
                ELSE NULL::integer
            END
        ) AS items_discrepancy
    FROM inventory.wo_lensa_list wl
    LEFT JOIN inventory.wo_lensa_header w_1 ON w_1.id = wl.header_id
    LEFT JOIN inventory.rekon_used_header r_1 ON r_1.id_pemakaian::text = w_1.pemakaian_id::text
    LEFT JOIN rl_agg rl ON rl.rekon_used_id = r_1.id AND rl.designator_id::text = wl.material_id::text
    GROUP BY wl.header_id
)
SELECT
    w.formatted_date AS tgl,
    COALESCE(wh.id, 0) AS warehouse_id,
    COALESCE(wh.name, w.nama_gudang, 'UNKNOWN'::character varying) AS warehouse_name,
    COALESCE(w.nama_gudang, 'UNKNOWN'::character varying) AS nama_gudang,
    COALESCE(b.service_area, 'UNKNOWN'::character varying) AS service_area,
    COUNT(w.id)::integer AS total_wo,
    COUNT(
        CASE
            WHEN w.rekon_check IS TRUE OR r.id IS NOT NULL THEN 1
            ELSE NULL::integer
        END
    )::integer AS total_wo_rekon,
    COUNT(
        CASE
            WHEN w.rekon_check IS FALSE AND r.id IS NULL THEN 1
            ELSE NULL::integer
        END
    )::integer AS total_wo_pending,
    ROUND(
        (
            COUNT(
                CASE
                    WHEN w.rekon_check IS TRUE OR r.id IS NOT NULL THEN 1
                    ELSE NULL::integer
                END
            )::numeric / NULLIF(COUNT(w.id), 0)::numeric
        ) * 100::numeric,
        2
    ) AS persentase_rekon,
    COALESCE(SUM(wia.total_qty_req), 0::numeric)::integer AS total_qty_req,
    COALESCE(SUM(wia.total_qty_used), 0::numeric) AS total_qty_used,
    COALESCE(SUM(wia.total_qty_req::numeric - wia.total_qty_used), 0::numeric) AS total_qty_selisih,
    COALESCE(SUM(wia.items_exact_match), 0::numeric)::integer AS items_exact_match,
    COALESCE(SUM(wia.items_discrepancy), 0::numeric)::integer AS items_discrepancy,
    COUNT(
        CASE
            WHEN (w.rekon_check IS TRUE OR r.id IS NOT NULL)
             AND (DATE(COALESCE(r.create_at, w.created_at) AT TIME ZONE 'Asia/Jakarta') - w.formatted_date) <= 1 THEN 1
            ELSE NULL::integer
        END
    )::integer AS count_sla_on_time,
    ROUND(
        AVG(DATE(COALESCE(r.create_at, w.created_at) AT TIME ZONE 'Asia/Jakarta') - w.formatted_date),
        1
    ) AS avg_sla_days,
    NOW() AS refreshed_at
FROM inventory.wo_lensa_header w
LEFT JOIN inventory.mas_wh wh ON wh.id = w.warehouse_id
LEFT JOIN hr.technicians t ON t.nik::text = w.nik_pemakai::text
LEFT JOIN hr.branches b ON b.id = t.branch_id
LEFT JOIN inventory.rekon_used_header r ON r.id_pemakaian::text = w.pemakaian_id::text
LEFT JOIN wo_items_agg wia ON wia.header_id = w.id
WHERE w.formatted_date IS NOT NULL
GROUP BY
    w.formatted_date,
    COALESCE(wh.id, 0),
    COALESCE(wh.name, w.nama_gudang, 'UNKNOWN'::character varying),
    COALESCE(w.nama_gudang, 'UNKNOWN'::character varying),
    COALESCE(b.service_area, 'UNKNOWN'::character varying);

CREATE UNIQUE INDEX idx_mv_wo_lensa_rekon_summary_uid
    ON analytics.mv_wo_lensa_rekon_summary USING btree (tgl, nama_gudang, service_area);
CREATE INDEX idx_mv_wo_lensa_rekon_summary_lookup
    ON analytics.mv_wo_lensa_rekon_summary USING btree (tgl DESC, warehouse_id, service_area);

CREATE MATERIALIZED VIEW analytics.mv_kpro_rekon_summary AS
SELECT
    DATE_TRUNC('day', k.statusdate AT TIME ZONE 'Asia/Jakarta')::date AS tgl,
    COALESCE(k.district_tif, 'UNKNOWN'::character varying) AS district_tif,
    COALESCE(k.datel_baru, 'UNKNOWN'::character varying) AS datel_baru,
    COUNT(k.id)::integer AS total_orders,
    COUNT(CASE WHEN r.id IS NOT NULL THEN 1 ELSE NULL::integer END)::integer AS total_rekon_lensa,
    COUNT(CASE WHEN r.id IS NULL THEN 1 ELSE NULL::integer END)::integer AS total_belum_rekon,
    ROUND(
        (
            COUNT(CASE WHEN r.id IS NOT NULL THEN 1 ELSE NULL::integer END)::numeric / NULLIF(COUNT(k.id), 0)::numeric
        ) * 100::numeric,
        2
    ) AS persentase_rekon,
    MAX(k.statusdate) AS max_statusdate,
    NOW() AS refreshed_at
FROM public.data_kpro k
LEFT JOIN LATERAL (
    SELECT ruh.id
    FROM inventory.rekon_used_header ruh
    WHERE ruh.wo_number::text = split_part(k.scorderno::text, '_', 1)
       OR ruh.wo_number::text = k.scorderno::text
    LIMIT 1
) r ON TRUE
WHERE k.statusdate IS NOT NULL
GROUP BY
    DATE_TRUNC('day', k.statusdate AT TIME ZONE 'Asia/Jakarta')::date,
    COALESCE(k.district_tif, 'UNKNOWN'::character varying),
    COALESCE(k.datel_baru, 'UNKNOWN'::character varying);

CREATE UNIQUE INDEX idx_mv_kpro_rekon_summary_uid
    ON analytics.mv_kpro_rekon_summary USING btree (tgl, district_tif, datel_baru);
CREATE INDEX idx_mv_kpro_rekon_summary_tgl_district
    ON analytics.mv_kpro_rekon_summary USING btree (tgl DESC, district_tif);

GRANT USAGE ON SCHEMA analytics TO mtms_app;
GRANT SELECT ON analytics.mv_out_sap_lensa_summary TO mtms_app;
GRANT SELECT ON analytics.mv_wo_lensa_rekon_summary TO mtms_app;
GRANT SELECT ON analytics.mv_kpro_rekon_summary TO mtms_app;

REFRESH MATERIALIZED VIEW analytics.mv_out_sap_lensa_summary;
REFRESH MATERIALIZED VIEW analytics.mv_wo_lensa_rekon_summary;
REFRESH MATERIALIZED VIEW analytics.mv_kpro_rekon_summary;

-- ---------------------------------------------------------------------------
-- 7. Update planner statistics on all modified tables (in-transaction ANALYZE)
-- ---------------------------------------------------------------------------
ANALYZE inventory.materials;
ANALYZE inventory.mas_wh;
ANALYZE inventory.out_lensa_ref_header;
ANALYZE inventory.out_lensa_ref_list;
ANALYZE inventory.out_lensa_ref_list_archive;
ANALYZE inventory.wo_lensa_header;
ANALYZE inventory.wo_lensa_list;
ANALYZE inventory.rekon_used_header;
ANALYZE inventory.rekon_used_list;
ANALYZE inventory.return_material_header;
ANALYZE inventory.return_material_items;
ANALYZE inventory.stock_policy;
ANALYZE inventory.transaction_used_header;
ANALYZE inventory.sap_out_header;
ANALYZE hr.employees;
ANALYZE nte_inventory.log_transaction_header;
ANALYZE nte_inventory.log_transaction_items;
ANALYZE public.data_kpro;
