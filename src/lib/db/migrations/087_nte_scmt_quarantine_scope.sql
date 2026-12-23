-- ============================================================================
-- Migration: 087_nte_scmt_quarantine_scope.sql
-- Description:
-- Mekanisme Karantina Big Data SN NTE (Single-Table State Machine):
-- 1. Menambah kolom status cakupan pada nte_inventory.mas_sn_nte:
--    is_in_scope, scope_status ('IN_WAREHOUSE', 'IN_TECHNICIAN', 'INSTALLED',
--    'QUARANTINED'), external_location_code, external_location_name, quarantined_at.
-- 2. Partial indexes pada is_in_scope = TRUE agar query UI Stock NTE tetap cepat.
-- 3. Backfill ~4.383 SN eksisting berdasarkan lokasi & transaksi gudang TERBARU:
--    - SN di gudang luar 11 lokasi -> QUARANTINED.
--    - SN di teknisi / terpasang yang transaksi gudang terakhirnya dari luar
--      11 lokasi (termasuk SN mutasi Surabaya/Madura/Probolinggo atau legacy
--      BULKUPLOAD tanpa jejak gudang 11 lokasi) -> QUARANTINED & putus last_warehouse_address.
-- 4. Memperbarui SP nte_inventory.sp_process_scmt_nte_batch agar otomatis memindah
--    SN keluar ke QUARANTINED dan mengaktifkannya kembali (is_in_scope = TRUE)
--    ketika masuk lagi ke salah satu 11 gudang aktif.
-- ============================================================================

ALTER TABLE nte_inventory.mas_sn_nte
    ADD COLUMN IF NOT EXISTS is_in_scope BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS scope_status VARCHAR(20) NOT NULL DEFAULT 'IN_WAREHOUSE',
    ADD COLUMN IF NOT EXISTS external_location_code VARCHAR(80),
    ADD COLUMN IF NOT EXISTS external_location_name VARCHAR(150),
    ADD COLUMN IF NOT EXISTS quarantined_at TIMESTAMPTZ;

ALTER TABLE nte_inventory.mas_sn_nte
    DROP CONSTRAINT IF EXISTS mas_sn_nte_scope_status_check;

ALTER TABLE nte_inventory.mas_sn_nte
    ADD CONSTRAINT mas_sn_nte_scope_status_check
    CHECK (scope_status IN ('IN_WAREHOUSE', 'IN_TECHNICIAN', 'INSTALLED', 'QUARANTINED'));

CREATE INDEX IF NOT EXISTS idx_sn_nte_in_scope_addr
    ON nte_inventory.mas_sn_nte (is_in_scope, address, inventory_status)
    WHERE is_in_scope = TRUE;

CREATE INDEX IF NOT EXISTS idx_sn_nte_in_scope_loc
    ON nte_inventory.mas_sn_nte (is_in_scope, location_type, last_warehouse_address)
    WHERE is_in_scope = TRUE;

CREATE INDEX IF NOT EXISTS idx_sn_nte_quarantined_at
    ON nte_inventory.mas_sn_nte (quarantined_at DESC)
    WHERE is_in_scope = FALSE;

-- ============================================================================
-- 2. BACKFILL DETERMINISTIK STATUS KARANTINA BERDASARKAN LOG GUDANG TERBARU
-- ============================================================================
WITH active_wh AS (
    SELECT address_name
    FROM nte_inventory.mas_address_nte
    WHERE sync_enabled = TRUE
),
latest_wh_trx AS (
    SELECT DISTINCT ON (lti.sn_id)
        lti.sn_id,
        lth.asal,
        lth.asal_type,
        lth.asal_code,
        lth.asal_name,
        lth.tujuan,
        lth.tujuan_type,
        lth.tujuan_code,
        lth.tujuan_name,
        (a_src.address_name IS NOT NULL) AS asal_in_11,
        (a_dst.address_name IS NOT NULL) AS tujuan_in_11
    FROM nte_inventory.log_transaction_items lti
    JOIN nte_inventory.log_transaction_header lth ON lth.id_transaksi = lti.id_transaksi
    LEFT JOIN active_wh a_src ON a_src.address_name = lth.asal
    LEFT JOIN active_wh a_dst ON a_dst.address_name = lth.tujuan
    WHERE lth.asal_type = 'WAREHOUSE' OR lth.tujuan_type = 'WAREHOUSE'
    ORDER BY lti.sn_id, lti.trx_created_at DESC, lti.scmt_log_index ASC NULLS LAST
),
resolved AS (
    SELECT
        sn.id AS sn_id,
        CASE
            WHEN a_cur.address_name IS NOT NULL THEN TRUE
            WHEN sn.location_type = 'WAREHOUSE' THEN FALSE
            WHEN lw.tujuan_in_11 IS TRUE THEN TRUE
            WHEN lw.asal_in_11 IS TRUE AND COALESCE(lw.tujuan_type, '') <> 'WAREHOUSE' THEN TRUE
            ELSE FALSE
        END AS next_is_in_scope,
        CASE
            WHEN a_cur.address_name IS NOT NULL THEN 'IN_WAREHOUSE'
            WHEN sn.location_type = 'WAREHOUSE' THEN 'QUARANTINED'
            WHEN lw.tujuan_in_11 IS TRUE
              OR (lw.asal_in_11 IS TRUE AND COALESCE(lw.tujuan_type, '') <> 'WAREHOUSE')
                THEN CASE WHEN sn.location_type = 'TECHNICIAN' THEN 'IN_TECHNICIAN' ELSE 'INSTALLED' END
            ELSE 'QUARANTINED'
        END AS next_scope_status,
        CASE
            WHEN a_cur.address_name IS NOT NULL THEN a_cur.address_name
            WHEN sn.location_type = 'WAREHOUSE' THEN NULL
            WHEN lw.tujuan_in_11 IS TRUE THEN lw.tujuan
            WHEN lw.asal_in_11 IS TRUE AND COALESCE(lw.tujuan_type, '') <> 'WAREHOUSE' THEN lw.asal
            ELSE NULL
        END AS next_last_wh,
        CASE
            WHEN a_cur.address_name IS NOT NULL THEN NULL
            WHEN sn.location_type = 'WAREHOUSE' THEN COALESCE(
                NULLIF(BTRIM(sn.location_code), ''),
                CASE WHEN lw.tujuan_type = 'WAREHOUSE' THEN lw.tujuan_code ELSE lw.asal_code END
            )
            WHEN lw.tujuan_in_11 IS TRUE
              OR (lw.asal_in_11 IS TRUE AND COALESCE(lw.tujuan_type, '') <> 'WAREHOUSE')
                THEN NULL
            ELSE COALESCE(
                CASE
                    WHEN lw.tujuan_type = 'WAREHOUSE' THEN lw.tujuan_code
                    WHEN lw.asal_type = 'WAREHOUSE' THEN lw.asal_code
                    ELSE NULL
                END,
                NULLIF(BTRIM(sn.location_code), '')
            )
        END AS next_ext_code,
        CASE
            WHEN a_cur.address_name IS NOT NULL THEN NULL
            WHEN sn.location_type = 'WAREHOUSE' THEN COALESCE(
                NULLIF(BTRIM(sn.location_description), ''),
                CASE WHEN lw.tujuan_type = 'WAREHOUSE' THEN lw.tujuan_name ELSE lw.asal_name END
            )
            WHEN lw.tujuan_in_11 IS TRUE
              OR (lw.asal_in_11 IS TRUE AND COALESCE(lw.tujuan_type, '') <> 'WAREHOUSE')
                THEN NULL
            ELSE COALESCE(
                CASE
                    WHEN lw.tujuan_type = 'WAREHOUSE' THEN lw.tujuan_name
                    WHEN lw.asal_type = 'WAREHOUSE' THEN lw.asal_name
                    ELSE NULL
                END,
                NULLIF(BTRIM(sn.location_description), '')
            )
        END AS next_ext_name,
        CASE
            WHEN a_cur.address_name IS NOT NULL THEN NULL
            WHEN sn.location_type = 'WAREHOUSE' THEN COALESCE(sn.last_trx_at, sn.updated_at, NOW())
            WHEN lw.tujuan_in_11 IS TRUE
              OR (lw.asal_in_11 IS TRUE AND COALESCE(lw.tujuan_type, '') <> 'WAREHOUSE')
                THEN NULL
            ELSE COALESCE(sn.last_trx_at, sn.updated_at, NOW())
        END AS next_quarantined_at
    FROM nte_inventory.mas_sn_nte sn
    LEFT JOIN active_wh a_cur ON a_cur.address_name = sn.address
    LEFT JOIN latest_wh_trx lw ON lw.sn_id = sn.id
)
UPDATE nte_inventory.mas_sn_nte sn
SET
    is_in_scope            = r.next_is_in_scope,
    scope_status           = r.next_scope_status,
    last_warehouse_address = r.next_last_wh,
    external_location_code = LEFT(NULLIF(BTRIM(r.next_ext_code), ''), 80),
    external_location_name = LEFT(NULLIF(BTRIM(r.next_ext_name), ''), 150),
    quarantined_at         = r.next_quarantined_at
FROM resolved r
WHERE sn.id = r.sn_id;

-- ============================================================================
-- 3. UPDATE STORED PROCEDURE sp_process_scmt_nte_batch (KARANTINA & RE-ENTRY)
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
    v_quarantined_sn    INT := 0;
BEGIN
    p_inserted_sn := 0;
    p_updated_sn := 0;
    p_touched_sn := 0;
    p_new_log_items := 0;
    p_error_count := 0;

    -- 1. Ambil dan kunci batch PENDING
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

    -- 2. Seed owner & inventory_status baru jika ada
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

    -- 3. Upsert mas_item_nte (TANPA menimpa type/merek/type_sn hasil kurasi)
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

    -- 4. Upsert regional log headers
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

    -- 5. Upsert mas_sn_nte termasuk state karantina & re-entry
    CREATE TEMP TABLE tmp_scmt_sn_stats (
        address_name VARCHAR(50),
        was_insert   BOOLEAN,
        is_in_scope  BOOLEAN
    ) ON COMMIT DROP;

    WITH upserted_sn AS (
        INSERT INTO nte_inventory.mas_sn_nte (
            serial_number, item_id, item_description, owner, address, last_warehouse_address,
            inventory_status, condition_status, location_type, location_code, location_description,
            scmt_item_id, mac_address, status_sap, asset_number, sap_id, purchase_reference, supplier,
            received_at, warranty_start_at, warranty_expired_at, wo_number, inet_number,
            holder_type, holder_code, holder_name,
            last_trx_id, last_trx_type, last_trx_status, last_trx_at,
            is_in_scope, scope_status, external_location_code, external_location_name, quarantined_at,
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
            COALESCE(r.is_in_scope, (a_cur.address_name IS NOT NULL OR a_last.address_name IS NOT NULL)),
            CASE
                WHEN r.scope_status IN ('IN_WAREHOUSE', 'IN_TECHNICIAN', 'INSTALLED', 'QUARANTINED')
                    THEN r.scope_status::VARCHAR(20)
                WHEN COALESCE(r.is_in_scope, (a_cur.address_name IS NOT NULL OR a_last.address_name IS NOT NULL)) = FALSE
                    THEN 'QUARANTINED'
                WHEN a_cur.address_name IS NOT NULL THEN 'IN_WAREHOUSE'
                WHEN r.location_type = 'TECHNICIAN' THEN 'IN_TECHNICIAN'
                ELSE 'INSTALLED'
            END,
            LEFT(NULLIF(BTRIM(r.external_location_code), ''), 80),
            LEFT(NULLIF(BTRIM(r.external_location_name), ''), 150),
            CASE
                WHEN COALESCE(r.is_in_scope, (a_cur.address_name IS NOT NULL OR a_last.address_name IS NOT NULL)) = FALSE
                    THEN NOW()
                ELSE NULL
            END,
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
            last_trx_at TEXT,
            is_in_scope BOOLEAN,
            scope_status TEXT,
            external_location_code TEXT,
            external_location_name TEXT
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
            last_warehouse_address = EXCLUDED.last_warehouse_address,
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
            is_in_scope            = EXCLUDED.is_in_scope,
            scope_status           = EXCLUDED.scope_status,
            external_location_code = EXCLUDED.external_location_code,
            external_location_name = EXCLUDED.external_location_name,
            quarantined_at         = CASE
                WHEN EXCLUDED.is_in_scope = TRUE THEN NULL
                ELSE COALESCE(nte_inventory.mas_sn_nte.quarantined_at, NOW())
            END,
            source_system          = 'SCMT',
            last_synced_at         = NOW(),
            updated_at             = NOW()
        RETURNING address, (xmax = 0) AS was_insert, is_in_scope
    )
    INSERT INTO tmp_scmt_sn_stats (address_name, was_insert, is_in_scope)
    SELECT address, was_insert, is_in_scope FROM upserted_sn;

    SELECT
        COALESCE(COUNT(*) FILTER (WHERE was_insert IS TRUE), 0)::INT,
        COALESCE(COUNT(*) FILTER (WHERE was_insert IS FALSE), 0)::INT,
        COALESCE(COUNT(*) FILTER (WHERE is_in_scope IS FALSE), 0)::INT
    INTO p_inserted_sn, p_updated_sn, v_quarantined_sn
    FROM tmp_scmt_sn_stats;

    -- 6. Bump last_synced_at untuk SN yang tidak berubah pada 11 gudang aktif
    WITH touched AS (
        UPDATE nte_inventory.mas_sn_nte sn
        SET
            is_in_scope            = TRUE,
            scope_status           = 'IN_WAREHOUSE',
            external_location_code = NULL,
            external_location_name = NULL,
            quarantined_at         = NULL,
            last_synced_at         = NOW()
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

    -- 8. Update timestamp & sync_checkpoints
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
            'quarantined_sn', v_quarantined_sn,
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
