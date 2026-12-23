-- ============================================================================
-- Migration: 086_nte_scmt_elt_staging_and_sps.sql
-- Description:
-- Mekanisme SP ELT & Token Management SCMT NTE (mengikuti pola ADR-007):
-- 1. Tabel staging etl.stg_scmt_nte_raw untuk menampung payload JSONB ekstraksi SCMT.
-- 2. Tabel konfigurasi nte_inventory.scmt_sync_config untuk token terenkripsi (AES-256-GCM)
--    dan status kesehatan sinkronisasi terakhir tanpa notifikasi Telegram.
-- 3. Perluasan nte_inventory.sync_checkpoints (AUTH_EXPIRED + last_attempt_at).
-- 4. Stored Procedure atomik nte_inventory.sp_process_scmt_nte_batch (Load & Transform)
--    dan nte_inventory.sp_record_scmt_sync_failure.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS etl;

-- ============================================================================
-- 1. TABEL STAGING ELT: etl.stg_scmt_nte_raw
-- ============================================================================
CREATE TABLE IF NOT EXISTS etl.stg_scmt_nte_raw (
    id                BIGSERIAL PRIMARY KEY,
    batch_id          UUID NOT NULL UNIQUE,
    source_action     VARCHAR(20) NOT NULL DEFAULT 'system'
        CHECK (source_action IN ('system', 'manual')),
    sync_mode         VARCHAR(20) NOT NULL DEFAULT 'incremental'
        CHECK (sync_mode IN ('incremental', 'full_enrich')),
    triggered_by      VARCHAR(50) NOT NULL DEFAULT 'system',
    raw_payload       JSONB NOT NULL,
    warehouse_count   INT NOT NULL DEFAULT 0,
    sn_count          INT NOT NULL DEFAULT 0,
    log_header_count  INT NOT NULL DEFAULT 0,
    log_item_count    INT NOT NULL DEFAULT 0,
    status            VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'PROCESSED', 'FAILED')),
    processed_at      TIMESTAMPTZ,
    error_message     TEXT,
    summary_result    JSONB,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stg_scmt_nte_status_created
    ON etl.stg_scmt_nte_raw (status, created_at DESC);

ALTER TABLE etl.stg_scmt_nte_raw ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS stg_scmt_nte_raw_select_policy ON etl.stg_scmt_nte_raw;
CREATE POLICY stg_scmt_nte_raw_select_policy ON etl.stg_scmt_nte_raw
    FOR SELECT USING (true);
DROP POLICY IF EXISTS stg_scmt_nte_raw_all_policy ON etl.stg_scmt_nte_raw;
CREATE POLICY stg_scmt_nte_raw_all_policy ON etl.stg_scmt_nte_raw
    FOR ALL USING (true) WITH CHECK (true);

-- ============================================================================
-- 2. KONFIGURASI SYNC & TOKEN TERENKRIPSI: nte_inventory.scmt_sync_config
-- ============================================================================
CREATE TABLE IF NOT EXISTS nte_inventory.scmt_sync_config (
    id                     SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    encrypted_token        TEXT,
    token_updated_at       TIMESTAMPTZ,
    token_updated_by       VARCHAR(50),
    token_iat              TIMESTAMPTZ,
    token_meta             JSONB,
    auth_status            VARCHAR(20) NOT NULL DEFAULT 'UNCONFIGURED'
        CHECK (auth_status IN ('ACTIVE', 'AUTH_EXPIRED', 'UNCONFIGURED')),
    last_sync_status       VARCHAR(20) NOT NULL DEFAULT 'IDLE'
        CHECK (last_sync_status IN ('IDLE', 'RUNNING', 'SUCCESS', 'FAILED', 'AUTH_EXPIRED')),
    last_sync_mode         VARCHAR(20),
    last_triggered_by      VARCHAR(50),
    last_sync_started_at   TIMESTAMPTZ,
    last_sync_finished_at  TIMESTAMPTZ,
    last_success_at        TIMESTAMPTZ,
    last_error_code        VARCHAR(40),
    last_error_message     TEXT,
    last_batch_id          UUID,
    created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO nte_inventory.scmt_sync_config (
    id,
    auth_status,
    last_sync_status,
    last_success_at
)
SELECT
    1,
    'UNCONFIGURED',
    CASE
        WHEN EXISTS (SELECT 1 FROM nte_inventory.sync_checkpoints WHERE status = 'SUCCESS') THEN 'SUCCESS'
        ELSE 'IDLE'
    END,
    (SELECT MAX(last_synced_at) FROM nte_inventory.sync_checkpoints)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE nte_inventory.scmt_sync_config ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS scmt_sync_config_select_policy ON nte_inventory.scmt_sync_config;
CREATE POLICY scmt_sync_config_select_policy ON nte_inventory.scmt_sync_config
    FOR SELECT USING (true);
DROP POLICY IF EXISTS scmt_sync_config_all_policy ON nte_inventory.scmt_sync_config;
CREATE POLICY scmt_sync_config_all_policy ON nte_inventory.scmt_sync_config
    FOR ALL USING (true) WITH CHECK (true);

-- ============================================================================
-- 3. PERLUASAN CHECKPOINTS: DUKUNGAN STATUS 'AUTH_EXPIRED' & last_attempt_at
-- ============================================================================
ALTER TABLE nte_inventory.sync_checkpoints
    ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE nte_inventory.sync_checkpoints
SET last_attempt_at = COALESCE(last_synced_at, created_at, NOW());

ALTER TABLE nte_inventory.sync_checkpoints
    DROP CONSTRAINT IF EXISTS sync_checkpoints_status_check;

ALTER TABLE nte_inventory.sync_checkpoints
    ADD CONSTRAINT sync_checkpoints_status_check
    CHECK (status IN ('SUCCESS', 'PARTIAL', 'FAILED', 'AUTH_EXPIRED'));

-- ============================================================================
-- 4. STORED PROCEDURE: sp_process_scmt_nte_batch (ELT TRANSFORM & LOAD ATOMIK)
-- ============================================================================
CREATE OR REPLACE PROCEDURE nte_inventory.sp_process_scmt_nte_batch(
    p_batch_id UUID,
    OUT p_inserted_sn INT,
    OUT p_updated_sn INT,
    OUT p_touched_sn INT,
    OUT p_new_log_items INT,
    OUT p_error_count INT
)
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_raw               JSONB;
    v_source_action     VARCHAR(20);
    v_sync_mode         VARCHAR(20);
    v_triggered_by      VARCHAR(50);
    v_items_json        JSONB;
    v_headers_json      JSONB;
    v_sns_full_json     JSONB;
    v_sns_touch_json    JSONB;
    v_log_items_json    JSONB;
    v_checkpoints_json  JSONB;
    v_headers_upserted  INT := 0;
BEGIN
    p_inserted_sn := 0;
    p_updated_sn := 0;
    p_touched_sn := 0;
    p_new_log_items := 0;
    p_error_count := 0;

    -- 1. Ambil dan kunci batch PENDING agar idempotent & bebas race condition
    SELECT
        s.raw_payload,
        s.source_action,
        s.sync_mode,
        s.triggered_by
    INTO
        v_raw,
        v_source_action,
        v_sync_mode,
        v_triggered_by
    FROM etl.stg_scmt_nte_raw s
    WHERE s.batch_id = p_batch_id
      AND s.status = 'PENDING'
    FOR UPDATE;

    IF v_raw IS NULL THEN
        RETURN;
    END IF;

    v_items_json       := COALESCE(v_raw->'items', '[]'::jsonb);
    v_headers_json     := COALESCE(v_raw->'headers', '[]'::jsonb);
    v_sns_full_json    := COALESCE(v_raw->'sns_full', '[]'::jsonb);
    v_sns_touch_json   := COALESCE(v_raw->'sns_touch', '[]'::jsonb);
    v_log_items_json   := COALESCE(v_raw->'log_items', '[]'::jsonb);
    v_checkpoints_json := COALESCE(v_raw->'checkpoints', '[]'::jsonb);

    -- 2. Seed owner & inventory_status baru jika ada dari SCMT
    INSERT INTO nte_inventory.mas_owner_nte (owner_code, display_label, is_active)
    SELECT DISTINCT
        LOWER(BTRIM(r.owner)),
        UPPER(BTRIM(r.owner)),
        TRUE
    FROM jsonb_to_recordset(v_sns_full_json) AS r(owner TEXT)
    WHERE NULLIF(BTRIM(r.owner), '') IS NOT NULL
    ON CONFLICT (owner_code) DO NOTHING;

    INSERT INTO nte_inventory.mas_status_nte (
        status_code, display_label, status_group, is_stock_available, sort_order
    )
    SELECT DISTINCT
        UPPER(BTRIM(r.inventory_status)),
        INITCAP(LOWER(BTRIM(r.inventory_status))),
        'unavailable',
        FALSE,
        99
    FROM jsonb_to_recordset(v_sns_full_json) AS r(inventory_status TEXT)
    WHERE NULLIF(BTRIM(r.inventory_status), '') IS NOT NULL
    ON CONFLICT (status_code) DO NOTHING;

    -- 3. Upsert mas_item_nte (TANPA menimpa kolom type/merek/type_sn hasil kurasi)
    INSERT INTO nte_inventory.mas_item_nte (
        type, merek, type_sn, item_description,
        scmt_product_id, scmt_product_code, is_active, updated_at
    )
    SELECT DISTINCT ON (NULLIF(BTRIM(x.item_description), ''))
        COALESCE(NULLIF(BTRIM(x.type), ''), 'NTE')::VARCHAR(20),
        COALESCE(NULLIF(BTRIM(x.merek), ''), 'UNKNOWN')::VARCHAR(30),
        COALESCE(NULLIF(BTRIM(x.type_sn), ''), LEFT(BTRIM(x.item_description), 50))::VARCHAR(50),
        LEFT(BTRIM(x.item_description), 100)::VARCHAR(100),
        x.scmt_product_id,
        LEFT(NULLIF(BTRIM(x.scmt_product_code), ''), 80)::VARCHAR(80),
        TRUE,
        NOW()
    FROM jsonb_to_recordset(v_items_json) AS x(
        type TEXT,
        merek TEXT,
        type_sn TEXT,
        item_description TEXT,
        scmt_product_id INTEGER,
        scmt_product_code TEXT
    )
    WHERE NULLIF(BTRIM(x.item_description), '') IS NOT NULL
    ON CONFLICT (item_description) DO UPDATE SET
        scmt_product_id   = COALESCE(nte_inventory.mas_item_nte.scmt_product_id, EXCLUDED.scmt_product_id),
        scmt_product_code = COALESCE(nte_inventory.mas_item_nte.scmt_product_code, EXCLUDED.scmt_product_code),
        is_active         = TRUE,
        updated_at        = NOW();

    -- 4. Upsert regional log headers (sebelum SN last_trx_id FK)
    WITH upserted_hdr AS (
        INSERT INTO nte_inventory.log_transaction_header (
            id_transaksi, source_system, type_transaksi, asal, tujuan,
            asal_type, asal_code, asal_name, tujuan_type, tujuan_code, tujuan_name,
            status, scan_status, created_by, approved_by, created_at, approved_at, raw_created_at, updated_at
        )
        SELECT DISTINCT ON (NULLIF(BTRIM(x.id_transaksi), ''))
            LEFT(BTRIM(x.id_transaksi), 120)::VARCHAR(120),
            'SCMT',
            COALESCE(NULLIF(BTRIM(x.type_transaksi), ''), 'UNKNOWN')::VARCHAR(60),
            a_src.address_name,
            a_dst.address_name,
            CASE WHEN x.asal_type IN ('WAREHOUSE', 'TECHNICIAN', 'CUSTOMER') THEN x.asal_type ELSE NULL END,
            LEFT(NULLIF(BTRIM(x.asal_code), ''), 80),
            LEFT(NULLIF(BTRIM(x.asal_name), ''), 150),
            CASE WHEN x.tujuan_type IN ('WAREHOUSE', 'TECHNICIAN', 'CUSTOMER') THEN x.tujuan_type ELSE NULL END,
            LEFT(NULLIF(BTRIM(x.tujuan_code), ''), 80),
            LEFT(NULLIF(BTRIM(x.tujuan_name), ''), 150),
            CASE
                WHEN x.status IN ('draft', 'request', 'approve', 'cancel', 'approved', 'submitted', 'dismantled', 'cancelled', 'COMPLETED', 'completed')
                    THEN x.status::VARCHAR(30)
                ELSE 'approved'
            END,
            LEFT(NULLIF(BTRIM(x.scan_status), ''), 20),
            COALESCE(LEFT(NULLIF(BTRIM(x.created_by), ''), 100), 'SCMT'),
            LEFT(NULLIF(BTRIM(x.approved_by), ''), 100),
            COALESCE(NULLIF(BTRIM(x.created_at), '')::TIMESTAMPTZ, NOW()),
            NULLIF(BTRIM(x.approved_at), '')::TIMESTAMPTZ,
            NULLIF(BTRIM(x.raw_created_at), '')::TIMESTAMPTZ,
            NOW()
        FROM jsonb_to_recordset(v_headers_json) AS x(
            id_transaksi TEXT,
            type_transaksi TEXT,
            asal TEXT,
            tujuan TEXT,
            asal_type TEXT,
            asal_code TEXT,
            asal_name TEXT,
            tujuan_type TEXT,
            tujuan_code TEXT,
            tujuan_name TEXT,
            status TEXT,
            scan_status TEXT,
            created_by TEXT,
            approved_by TEXT,
            created_at TEXT,
            approved_at TEXT,
            raw_created_at TEXT
        )
        LEFT JOIN nte_inventory.mas_address_nte a_src ON a_src.address_name = NULLIF(BTRIM(x.asal), '')
        LEFT JOIN nte_inventory.mas_address_nte a_dst ON a_dst.address_name = NULLIF(BTRIM(x.tujuan), '')
        WHERE NULLIF(BTRIM(x.id_transaksi), '') IS NOT NULL
        ON CONFLICT (id_transaksi) DO UPDATE SET
            status      = EXCLUDED.status,
            scan_status = EXCLUDED.scan_status,
            approved_by = COALESCE(EXCLUDED.approved_by, nte_inventory.log_transaction_header.approved_by),
            approved_at = COALESCE(EXCLUDED.approved_at, nte_inventory.log_transaction_header.approved_at),
            updated_at  = NOW()
        WHERE nte_inventory.log_transaction_header.source_system = 'SCMT'
        RETURNING 1
    )
    SELECT COUNT(*)::INT INTO v_headers_upserted FROM upserted_hdr;

    -- 5. Upsert mas_sn_nte (hanya add/update, TIDAK PERNAH DELETE SN)
    CREATE TEMP TABLE tmp_scmt_sn_stats (
        address_name VARCHAR(50),
        was_insert   BOOLEAN
    ) ON COMMIT DROP;

    WITH upserted_sn AS (
        INSERT INTO nte_inventory.mas_sn_nte (
            serial_number, item_id, item_description, owner, address, last_warehouse_address,
            inventory_status, condition_status, location_type, location_code, location_description,
            scmt_item_id, mac_address, status_sap, asset_number, sap_id, purchase_reference, supplier,
            received_at, warranty_start_at, warranty_expired_at, wo_number, inet_number,
            holder_type, holder_code, holder_name,
            last_trx_id, last_trx_type, last_trx_status, last_trx_at,
            source_system, first_seen_at, last_synced_at, created_at, updated_at
        )
        SELECT DISTINCT ON (NULLIF(BTRIM(r.serial_number), ''))
            LEFT(BTRIM(r.serial_number), 100)::VARCHAR(100),
            mi.id,
            mi.item_description,
            LOWER(BTRIM(r.owner))::VARCHAR(50),
            a_cur.address_name,
            a_last.address_name,
            UPPER(BTRIM(r.inventory_status))::VARCHAR(30),
            CASE
                WHEN UPPER(BTRIM(r.condition_status)) IN ('NORMAL', 'DAMAGE', 'REFURBISH')
                    THEN UPPER(BTRIM(r.condition_status))::VARCHAR(20)
                ELSE 'NORMAL'
            END,
            CASE
                WHEN r.location_type IN ('WAREHOUSE', 'TECHNICIAN', 'CUSTOMER') THEN r.location_type::VARCHAR(20)
                ELSE 'WAREHOUSE'
            END,
            LEFT(NULLIF(BTRIM(r.location_code), ''), 80),
            LEFT(NULLIF(BTRIM(r.location_description), ''), 150),
            r.scmt_item_id,
            LEFT(NULLIF(BTRIM(r.mac_address), ''), 32),
            LEFT(NULLIF(BTRIM(r.status_sap), ''), 20),
            LEFT(NULLIF(BTRIM(r.asset_number), ''), 50),
            r.sap_id,
            LEFT(NULLIF(BTRIM(r.purchase_reference), ''), 100),
            LEFT(NULLIF(BTRIM(r.supplier), ''), 100),
            NULLIF(BTRIM(r.received_at), '')::TIMESTAMPTZ,
            NULLIF(BTRIM(r.warranty_start_at), '')::TIMESTAMPTZ,
            NULLIF(BTRIM(r.warranty_expired_at), '')::TIMESTAMPTZ,
            LEFT(NULLIF(BTRIM(r.wo_number), ''), 50),
            LEFT(NULLIF(BTRIM(r.inet_number), ''), 50),
            CASE WHEN r.holder_type IN ('WAREHOUSE', 'TECHNICIAN', 'CUSTOMER') THEN r.holder_type ELSE NULL END,
            LEFT(NULLIF(BTRIM(r.holder_code), ''), 80),
            LEFT(NULLIF(BTRIM(r.holder_name), ''), 150),
            lth.id_transaksi,
            LEFT(NULLIF(BTRIM(r.last_trx_type), ''), 60),
            LEFT(NULLIF(BTRIM(r.last_trx_status), ''), 30),
            NULLIF(BTRIM(r.last_trx_at), '')::TIMESTAMPTZ,
            'SCMT',
            NOW(),
            NOW(),
            NOW(),
            NOW()
        FROM jsonb_to_recordset(v_sns_full_json) AS r(
            serial_number TEXT,
            item_description TEXT,
            owner TEXT,
            address TEXT,
            last_warehouse_address TEXT,
            inventory_status TEXT,
            condition_status TEXT,
            location_type TEXT,
            location_code TEXT,
            location_description TEXT,
            scmt_item_id BIGINT,
            mac_address TEXT,
            status_sap TEXT,
            asset_number TEXT,
            sap_id BIGINT,
            purchase_reference TEXT,
            supplier TEXT,
            received_at TEXT,
            warranty_start_at TEXT,
            warranty_expired_at TEXT,
            wo_number TEXT,
            inet_number TEXT,
            holder_type TEXT,
            holder_code TEXT,
            holder_name TEXT,
            last_trx_id TEXT,
            last_trx_type TEXT,
            last_trx_status TEXT,
            last_trx_at TEXT
        )
        JOIN nte_inventory.mas_item_nte mi
          ON mi.item_description = LEFT(BTRIM(r.item_description), 100)
        LEFT JOIN nte_inventory.mas_address_nte a_cur
          ON a_cur.address_name = NULLIF(BTRIM(r.address), '')
        LEFT JOIN nte_inventory.mas_address_nte a_last
          ON a_last.address_name = NULLIF(BTRIM(r.last_warehouse_address), '')
        LEFT JOIN nte_inventory.log_transaction_header lth
          ON lth.id_transaksi = LEFT(NULLIF(BTRIM(r.last_trx_id), ''), 120)
        WHERE NULLIF(BTRIM(r.serial_number), '') IS NOT NULL
        ON CONFLICT (serial_number) DO UPDATE SET
            item_id                = EXCLUDED.item_id,
            item_description       = EXCLUDED.item_description,
            owner                  = EXCLUDED.owner,
            address                = EXCLUDED.address,
            last_warehouse_address = COALESCE(EXCLUDED.last_warehouse_address, nte_inventory.mas_sn_nte.last_warehouse_address),
            inventory_status       = EXCLUDED.inventory_status,
            condition_status       = EXCLUDED.condition_status,
            location_type          = EXCLUDED.location_type,
            location_code          = EXCLUDED.location_code,
            location_description   = EXCLUDED.location_description,
            scmt_item_id           = COALESCE(EXCLUDED.scmt_item_id, nte_inventory.mas_sn_nte.scmt_item_id),
            mac_address            = COALESCE(EXCLUDED.mac_address, nte_inventory.mas_sn_nte.mac_address),
            status_sap             = EXCLUDED.status_sap,
            asset_number           = EXCLUDED.asset_number,
            sap_id                 = EXCLUDED.sap_id,
            purchase_reference     = COALESCE(EXCLUDED.purchase_reference, nte_inventory.mas_sn_nte.purchase_reference),
            supplier               = COALESCE(EXCLUDED.supplier, nte_inventory.mas_sn_nte.supplier),
            received_at            = COALESCE(EXCLUDED.received_at, nte_inventory.mas_sn_nte.received_at),
            warranty_start_at      = COALESCE(EXCLUDED.warranty_start_at, nte_inventory.mas_sn_nte.warranty_start_at),
            warranty_expired_at    = COALESCE(EXCLUDED.warranty_expired_at, nte_inventory.mas_sn_nte.warranty_expired_at),
            wo_number              = COALESCE(EXCLUDED.wo_number, nte_inventory.mas_sn_nte.wo_number),
            inet_number            = EXCLUDED.inet_number,
            holder_type            = EXCLUDED.holder_type,
            holder_code            = EXCLUDED.holder_code,
            holder_name            = EXCLUDED.holder_name,
            last_trx_id            = EXCLUDED.last_trx_id,
            last_trx_type          = EXCLUDED.last_trx_type,
            last_trx_status        = EXCLUDED.last_trx_status,
            last_trx_at            = EXCLUDED.last_trx_at,
            source_system          = 'SCMT',
            last_synced_at         = NOW(),
            updated_at             = NOW()
        RETURNING address, (xmax = 0) AS was_insert
    )
    INSERT INTO tmp_scmt_sn_stats (address_name, was_insert)
    SELECT address, was_insert FROM upserted_sn;

    SELECT
        COALESCE(COUNT(*) FILTER (WHERE was_insert IS TRUE), 0)::INT,
        COALESCE(COUNT(*) FILTER (WHERE was_insert IS FALSE), 0)::INT
    INTO p_inserted_sn, p_updated_sn
    FROM tmp_scmt_sn_stats;

    -- 6. Bump last_synced_at untuk SN yang tidak berubah pada mode incremental
    WITH touched AS (
        UPDATE nte_inventory.mas_sn_nte sn
        SET last_synced_at = NOW()
        FROM jsonb_to_recordset(v_sns_touch_json) AS t(serial_number TEXT)
        WHERE sn.serial_number = NULLIF(BTRIM(t.serial_number), '')
        RETURNING 1
    )
    SELECT COUNT(*)::INT INTO p_touched_sn FROM touched;

    -- 7. Insert deduplicated log items dengan FK ketat
    WITH ins_items AS (
        INSERT INTO nte_inventory.log_transaction_items (
            id_transaksi, sn_id, item_id, serial_number, item_description,
            created_at, trx_created_at, condition_status, asset_status, scmt_log_index
        )
        SELECT DISTINCT ON (lth.id_transaksi, sn.id)
            lth.id_transaksi,
            sn.id,
            mi.id,
            sn.serial_number,
            mi.item_description,
            COALESCE(NULLIF(BTRIM(li.trx_created_at), '')::TIMESTAMPTZ, NOW()),
            COALESCE(NULLIF(BTRIM(li.trx_created_at), '')::TIMESTAMPTZ, NOW()),
            LEFT(NULLIF(BTRIM(li.condition_status), ''), 20),
            LEFT(NULLIF(BTRIM(li.asset_status), ''), 20),
            li.scmt_log_index
        FROM jsonb_to_recordset(v_log_items_json) AS li(
            id_transaksi TEXT,
            serial_number TEXT,
            item_description TEXT,
            trx_created_at TEXT,
            condition_status TEXT,
            asset_status TEXT,
            scmt_log_index INTEGER
        )
        JOIN nte_inventory.log_transaction_header lth
          ON lth.id_transaksi = LEFT(BTRIM(li.id_transaksi), 120)
        JOIN nte_inventory.mas_sn_nte sn
          ON sn.serial_number = LEFT(BTRIM(li.serial_number), 100)
        JOIN nte_inventory.mas_item_nte mi
          ON mi.item_description = LEFT(BTRIM(li.item_description), 100)
        ON CONFLICT (id_transaksi, sn_id) DO NOTHING
        RETURNING id
    )
    SELECT COUNT(*)::INT INTO p_new_log_items FROM ins_items;

    -- 8. Update timestamp & sync_checkpoints untuk gudang yang disinkronkan
    UPDATE nte_inventory.mas_address_nte a
    SET last_synced_at = NOW()
    FROM jsonb_to_recordset(v_checkpoints_json) AS c(address_name TEXT)
    WHERE a.address_name = NULLIF(BTRIM(c.address_name), '');

    INSERT INTO nte_inventory.sync_checkpoints (
        address_name, scmt_location_id, total_sn, inserted_sn, updated_sn,
        new_log_headers, new_log_items, status, error_message, last_synced_at, last_attempt_at
    )
    SELECT
        c.address_name::VARCHAR(50),
        c.scmt_location_id,
        COALESCE(c.total_sn, 0),
        COALESCE(COUNT(*) FILTER (WHERE s.was_insert IS TRUE), 0)::INT,
        COALESCE(COUNT(*) FILTER (WHERE s.was_insert IS FALSE), 0)::INT,
        v_headers_upserted,
        p_new_log_items,
        'SUCCESS',
        NULL,
        NOW(),
        NOW()
    FROM jsonb_to_recordset(v_checkpoints_json) AS c(
        address_name TEXT,
        scmt_location_id BIGINT,
        total_sn INTEGER
    )
    LEFT JOIN tmp_scmt_sn_stats s ON s.address_name = c.address_name
    WHERE NULLIF(BTRIM(c.address_name), '') IS NOT NULL
    GROUP BY c.address_name, c.scmt_location_id, c.total_sn
    ON CONFLICT (address_name) DO UPDATE SET
        scmt_location_id = EXCLUDED.scmt_location_id,
        total_sn         = EXCLUDED.total_sn,
        inserted_sn      = EXCLUDED.inserted_sn,
        updated_sn       = EXCLUDED.updated_sn,
        new_log_headers  = EXCLUDED.new_log_headers,
        new_log_items    = EXCLUDED.new_log_items,
        status           = 'SUCCESS',
        error_message    = NULL,
        last_synced_at   = NOW(),
        last_attempt_at  = NOW();

    -- 9. Update config & status staging PROCESSED + retensi > 30 hari
    UPDATE nte_inventory.scmt_sync_config
    SET
        auth_status           = 'ACTIVE',
        last_sync_status      = 'SUCCESS',
        last_sync_mode        = v_sync_mode,
        last_triggered_by     = v_triggered_by,
        last_sync_finished_at = NOW(),
        last_success_at       = NOW(),
        last_error_code       = NULL,
        last_error_message    = NULL,
        last_batch_id         = p_batch_id,
        updated_at            = NOW()
    WHERE id = 1;

    UPDATE etl.stg_scmt_nte_raw
    SET
        status         = 'PROCESSED',
        processed_at   = NOW(),
        error_message  = NULL,
        summary_result = jsonb_build_object(
            'inserted_sn', p_inserted_sn,
            'updated_sn', p_updated_sn,
            'touched_sn', p_touched_sn,
            'headers_upserted', v_headers_upserted,
            'new_log_items', p_new_log_items
        )
    WHERE batch_id = p_batch_id;

    DELETE FROM etl.stg_scmt_nte_raw
    WHERE status = 'PROCESSED'
      AND created_at < NOW() - INTERVAL '30 days';

EXCEPTION WHEN OTHERS THEN
    p_error_count := 1;

    UPDATE etl.stg_scmt_nte_raw
    SET
        status        = 'FAILED',
        error_message = SQLERRM,
        processed_at  = NOW()
    WHERE batch_id = p_batch_id;

    UPDATE nte_inventory.scmt_sync_config
    SET
        last_sync_status      = 'FAILED',
        last_sync_finished_at = NOW(),
        last_error_code       = 'SP_ERROR',
        last_error_message    = LEFT(SQLERRM, 500),
        last_batch_id         = p_batch_id,
        updated_at            = NOW()
    WHERE id = 1;

    RAISE WARNING '[ELT-SCMT-NTE] Batch % failed: %', p_batch_id, SQLERRM;
END;
$$;

-- ============================================================================
-- 5. STORED PROCEDURE: sp_record_scmt_sync_failure (RECORD AUTH/EXTRACT ERROR)
-- ============================================================================
CREATE OR REPLACE PROCEDURE nte_inventory.sp_record_scmt_sync_failure(
    p_sync_mode VARCHAR(20),
    p_triggered_by VARCHAR(50),
    p_error_code VARCHAR(40),
    p_error_message TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_is_auth BOOLEAN := p_error_code IN ('HTTP_401', 'HTTP_403', 'NO_TOKEN', 'AUTH_EXPIRED');
    v_cp_status VARCHAR(20) := CASE WHEN v_is_auth THEN 'AUTH_EXPIRED' ELSE 'FAILED' END;
    v_msg TEXT := LEFT(COALESCE(NULLIF(BTRIM(p_error_message), ''), 'Sinkronisasi SCMT gagal.'), 500);
BEGIN
    UPDATE nte_inventory.scmt_sync_config
    SET
        auth_status = CASE
            WHEN p_error_code = 'NO_TOKEN' THEN 'UNCONFIGURED'
            WHEN v_is_auth THEN 'AUTH_EXPIRED'
            ELSE auth_status
        END,
        last_sync_status      = CASE WHEN v_is_auth THEN 'AUTH_EXPIRED' ELSE 'FAILED' END,
        last_sync_mode        = COALESCE(p_sync_mode, last_sync_mode),
        last_triggered_by     = COALESCE(p_triggered_by, last_triggered_by),
        last_sync_finished_at = NOW(),
        last_error_code       = LEFT(COALESCE(p_error_code, 'FAILED'), 40),
        last_error_message    = v_msg,
        updated_at            = NOW()
    WHERE id = 1;

    -- Perbarui status attempt tanpa menimpa last_synced_at sukses terakhir
    UPDATE nte_inventory.sync_checkpoints cp
    SET
        status          = v_cp_status,
        error_message   = v_msg,
        last_attempt_at = NOW()
    FROM nte_inventory.mas_address_nte a
    WHERE a.address_name = cp.address_name
      AND a.sync_enabled = TRUE;
END;
$$;

-- ============================================================================
-- 6. HAK AKSES ROLE imam (SECURITY L3 COMPLIANCE)
-- ============================================================================
GRANT USAGE ON SCHEMA etl TO imam;
GRANT SELECT, INSERT, UPDATE, DELETE ON etl.stg_scmt_nte_raw TO imam;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA etl TO imam;

GRANT SELECT, INSERT, UPDATE, DELETE ON nte_inventory.scmt_sync_config TO imam;

REVOKE EXECUTE ON PROCEDURE nte_inventory.sp_process_scmt_nte_batch(UUID, INT, INT, INT, INT, INT) FROM PUBLIC;
GRANT EXECUTE ON PROCEDURE nte_inventory.sp_process_scmt_nte_batch(UUID, INT, INT, INT, INT, INT) TO imam;

REVOKE EXECUTE ON PROCEDURE nte_inventory.sp_record_scmt_sync_failure(VARCHAR, VARCHAR, VARCHAR, TEXT) FROM PUBLIC;
GRANT EXECUTE ON PROCEDURE nte_inventory.sp_record_scmt_sync_failure(VARCHAR, VARCHAR, VARCHAR, TEXT) TO imam;
