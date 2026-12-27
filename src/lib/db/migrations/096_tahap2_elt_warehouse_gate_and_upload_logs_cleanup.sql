-- =============================================================================
-- Migration 096: Tahap 2 — Database-Centric ELT Priority & Log Consolidation
-- =============================================================================
-- 1. Drop redundant legacy public.upload_logs table (replaced by etl.upload_logs).
-- 2. Enforce master warehouse alias gate & deterministic LATERAL lookups inside
--    inventory.sp_process_stg_out_lensa and inventory.sp_process_stg_wo_lensa so
--    raw scraped payloads do not rely on hardcoded TS warehouse dictionaries:
--      - Unmapped warehouse names are logged to inventory.unmapped_alias_log.
--      - New headers with unmapped warehouse names (e.g. non-master SO) are skipped
--        from landing tables instead of relying on pre-staging TS filtering.
--      - Detail-only updates for existing headers (warehouse_id already resolved)
--        continue to update details safely while preserving formatted_date/wh FK.
-- 3. Preserve FAILED jobs in etl.import_jobs during 90-day retention cleanup
--    (AGENTS.md §1.9) and consolidate ETL log/staging pruning inside
--    inventory.sp_archive_old_inventory_records.
-- =============================================================================

-- 1. Drop obsolete public.upload_logs (no active SPs/views/repositories reference it)
DROP TABLE IF EXISTS public.upload_logs;

-- 2. Out Lensa ELT Stored Procedure: Enforce DB warehouse alias gate + deterministic joins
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

    -- 1. Validasi keberadaan batch di staging
    SELECT COUNT(*) INTO v_total_raw
    FROM etl.stg_out_lensa_raw
    WHERE batch_id = p_batch_id AND status = 'PENDING';

    IF v_total_raw = 0 THEN
        RETURN;
    END IF;

    -- 2. Parsing raw payload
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

    -- 3. Catat anomali alias gudang baru ke inventory.unmapped_alias_log
    INSERT INTO inventory.unmapped_alias_log (alias_type, raw_value, source_system, regional)
    SELECT DISTINCT 'WAREHOUSE', t.nama_gudang, 'LENSA_OUT', t.regional
    FROM tmp_stg_out_headers t
    WHERE t.nama_gudang IS NOT NULL
      AND NOT EXISTS (
          SELECT 1 FROM inventory.warehouse_alias wa
          WHERE LOWER(TRIM(wa.alias_name)) = LOWER(TRIM(t.nama_gudang))
      )
    ON CONFLICT DO NOTHING;

    -- 4. Upsert Header ke inventory.out_lensa_ref_header (DB-Centric Warehouse Alias Gate)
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
        -- Hanya terima header yang valid di master gudang (atau detail-only update header existing)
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
            h.tgl_entry,
            h.formatted_date,
            h.resolved_nama_gudang,
            h.resolved_warehouse_id,
            h.regional,
            h.project_id,
            h.mitra,
            h.nik_pemakai,
            h.reservation_id_sap,
            h.scraped_by_username,
            h.gi_number,
            h.status_proses,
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

    -- 5. Jika batch menyertakan detail items (array tidak kosong)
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
            NULLIF(REGEXP_REPLACE(COALESCE(
                NULLIF(TRIM(ui.item_elem->>'qty_req'), ''),
                NULLIF(TRIM(ui.item_elem->>'QTY REQUEST'), ''),
                NULLIF(TRIM(ui.item_elem->>'QTY REQ PR'), ''),
                NULLIF(TRIM(ui.item_elem->>'QTY'), ''),
                ''
            )::text, '[^0-9.]', '', 'g'), '')::NUMERIC(10,2),
            COALESCE(NULLIF(REGEXP_REPLACE(COALESCE(
                NULLIF(TRIM(ui.item_elem->>'qty_approve'), ''),
                NULLIF(TRIM(ui.item_elem->>'QTY APPROVE'), ''),
                NULLIF(TRIM(ui.item_elem->>'QTY ACCEPTED'), ''),
                NULLIF(TRIM(ui.item_elem->>'QTY'), ''),
                '0'
            )::text, '[^0-9.]', '', 'g'), '')::NUMERIC(10,2), 0),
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

    -- 6. Update status staging record
    UPDATE etl.stg_out_lensa_raw
    SET status = 'PROCESSED', processed_at = NOW()
    WHERE batch_id = p_batch_id;

    -- 7. Retensi otomatis: hapus data staging PROCESSED > 90 hari (FAILED dipertahankan untuk audit)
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

REVOKE ALL ON PROCEDURE inventory.sp_process_stg_out_lensa(uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON PROCEDURE inventory.sp_process_stg_out_lensa(uuid, integer, integer) TO imam, mtms_app;

-- 3. WO Lensa ELT Stored Procedure: Enforce DB warehouse alias gate + deterministic joins
CREATE OR REPLACE PROCEDURE inventory.sp_process_stg_wo_lensa(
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

    -- 1. Validasi batch
    SELECT COUNT(*) INTO v_total_raw
    FROM etl.stg_wo_lensa_raw
    WHERE batch_id = p_batch_id AND status = 'PENDING';

    IF v_total_raw = 0 THEN
        RETURN;
    END IF;

    -- 2. Parsing raw payload
    CREATE TEMPORARY TABLE tmp_stg_wo_headers ON COMMIT DROP AS
    WITH unnested_elements AS (
        SELECT
            s.id AS stg_id,
            s.regional AS stg_regional,
            elem
        FROM etl.stg_wo_lensa_raw s,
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
        NULLIF(TRIM(elem->>'pemakaian_id'), '')::BIGINT AS pemakaian_id,
        NULLIF(TRIM(elem->>'wo_number'), '') AS wo_number,
        NULLIF(TRIM(elem->>'nama_gudang'), '') AS nama_gudang,
        NULLIF(TRIM(elem->>'nik_pemakai'), '') AS nik_pemakai,
        NULLIF(TRIM(elem->>'gi_number'), '') AS gi_number,
        NULLIF(TRIM(elem->>'tanggal_update'), '') AS tanggal_update,
        COALESCE(
            NULLIF(TRIM(elem->>'formatted_date'), '')::DATE,
            CASE
                WHEN elem->>'tanggal_update' ~ '^\d{4}-\d{2}-\d{2}' THEN (elem->>'tanggal_update')::DATE
                WHEN elem->>'tanggal_update' ~ '^\d{2}-\d{2}-\d{4}' THEN to_date(SUBSTRING(elem->>'tanggal_update' FROM 1 FOR 10), 'DD-MM-YYYY')
                WHEN NULLIF(TRIM(elem->>'wo_number'), '') IS NOT NULL THEN CURRENT_DATE
                ELSE NULL
            END
        ) AS formatted_date,
        NULLIF(TRIM(elem->>'type'), '') AS type,
        NULLIF(TRIM(elem->>'wbs'), '') AS wbs,
        COALESCE(NULLIF(TRIM(elem->>'regional'), ''), stg_regional, 'REGIONAL-5') AS regional,
        elem->'items' AS items_payload
    FROM unnested_elements
    WHERE NULLIF(TRIM(elem->>'pemakaian_id'), '') IS NOT NULL;

    -- 3. Catat anomali alias gudang
    INSERT INTO inventory.unmapped_alias_log (alias_type, raw_value, source_system, regional)
    SELECT DISTINCT 'WAREHOUSE', t.nama_gudang, 'LENSA_WO', t.regional
    FROM tmp_stg_wo_headers t
    WHERE t.nama_gudang IS NOT NULL
      AND NOT EXISTS (
          SELECT 1 FROM inventory.warehouse_alias wa
          WHERE LOWER(TRIM(wa.alias_name)) = LOWER(TRIM(t.nama_gudang))
      )
    ON CONFLICT DO NOTHING;

    -- 4. Rollback rejected WO jika terdeteksi 'REJECTED'
    UPDATE inventory.wo_lensa_header wh
    SET wo_number = 'REJECTED', rekon_check = FALSE
    FROM tmp_stg_wo_headers t
    WHERE wh.pemakaian_id = t.pemakaian_id
      AND t.wo_number IS NOT NULL
      AND UPPER(t.wo_number) LIKE '%REJECTED%';

    -- 5. Upsert Header ke inventory.wo_lensa_header (DB-Centric Warehouse Alias Gate)
    CREATE TEMPORARY TABLE tmp_upserted_wo_headers (
        id BIGINT,
        pemakaian_id BIGINT
    ) ON COMMIT DROP;

    WITH ranked_headers AS (
        SELECT *,
               ROW_NUMBER() OVER (
                   PARTITION BY pemakaian_id
                   ORDER BY formatted_date DESC NULLS LAST, tanggal_update DESC NULLS LAST
               ) AS rn
        FROM tmp_stg_wo_headers
        WHERE COALESCE(UPPER(wo_number), '') NOT LIKE '%REJECTED%'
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
                (dh.formatted_date IS NOT NULL AND dh.formatted_date <= '2026-10-31'::DATE)
                OR EXISTS (
                    SELECT 1 FROM inventory.rekon_used_header ruh
                    WHERE ruh.id_pemakaian = dh.pemakaian_id::text
                )
                OR (
                    dh.wo_number IS NOT NULL
                    AND EXISTS (
                        SELECT 1 FROM inventory.rekon_used_header ruh
                        WHERE TRIM(BOTH FROM ruh.wo_number) = dh.wo_number
                    )
                )
            ) AS is_rekon_check
        FROM dedup_headers dh
        LEFT JOIN inventory.wo_lensa_header existing
          ON existing.pemakaian_id = dh.pemakaian_id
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
        -- Hanya terima header yang valid di master gudang (atau detail-only update header existing)
        WHERE COALESCE(wa.warehouse_id, existing.warehouse_id) IS NOT NULL
    ),
    upserted_rows AS (
        INSERT INTO inventory.wo_lensa_header (
            pemakaian_id,
            gi_number,
            nama_gudang,
            warehouse_id,
            nik_pemakai,
            tanggal_update,
            formatted_date,
            type,
            wbs,
            wo_number,
            rekon_check,
            created_at
        )
        SELECT
            h.pemakaian_id,
            h.gi_number,
            h.resolved_nama_gudang,
            h.resolved_warehouse_id,
            h.nik_pemakai,
            h.tanggal_update,
            COALESCE(h.formatted_date, CURRENT_DATE),
            h.type,
            h.wbs,
            h.wo_number,
            h.is_rekon_check,
            NOW()
        FROM headers_to_upsert h
        ON CONFLICT (pemakaian_id) DO UPDATE SET
            gi_number = COALESCE(EXCLUDED.gi_number, inventory.wo_lensa_header.gi_number),
            nama_gudang = COALESCE(EXCLUDED.nama_gudang, inventory.wo_lensa_header.nama_gudang),
            warehouse_id = COALESCE(EXCLUDED.warehouse_id, inventory.wo_lensa_header.warehouse_id),
            nik_pemakai = COALESCE(EXCLUDED.nik_pemakai, inventory.wo_lensa_header.nik_pemakai),
            tanggal_update = COALESCE(EXCLUDED.tanggal_update, inventory.wo_lensa_header.tanggal_update),
            formatted_date = CASE
                WHEN inventory.wo_lensa_header.formatted_date IS NOT NULL AND EXCLUDED.wo_number IS NULL
                    THEN inventory.wo_lensa_header.formatted_date
                ELSE COALESCE(EXCLUDED.formatted_date, inventory.wo_lensa_header.formatted_date)
            END,
            type = COALESCE(EXCLUDED.type, inventory.wo_lensa_header.type),
            wbs = COALESCE(EXCLUDED.wbs, inventory.wo_lensa_header.wbs),
            wo_number = COALESCE(EXCLUDED.wo_number, inventory.wo_lensa_header.wo_number),
            rekon_check = CASE
                WHEN inventory.wo_lensa_header.rekon_check = TRUE THEN TRUE
                ELSE EXCLUDED.rekon_check
            END
        RETURNING id, pemakaian_id
    )
    INSERT INTO tmp_upserted_wo_headers (id, pemakaian_id)
    SELECT id, pemakaian_id FROM upserted_rows;

    GET DIAGNOSTICS p_processed_count = ROW_COUNT;

    -- 6. Detail Items
    IF EXISTS (
        SELECT 1 FROM tmp_stg_wo_headers
        WHERE items_payload IS NOT NULL
          AND jsonb_typeof(items_payload) = 'array'
          AND jsonb_array_length(items_payload) > 0
    ) THEN
        DELETE FROM inventory.wo_lensa_list
        WHERE header_id IN (
            SELECT u.id
            FROM tmp_upserted_wo_headers u
            JOIN tmp_stg_wo_headers s ON s.pemakaian_id = u.pemakaian_id
            WHERE s.items_payload IS NOT NULL AND jsonb_typeof(s.items_payload) = 'array'
        );

        WITH unnested_items AS (
            SELECT
                u.id AS header_id,
                item_elem
            FROM tmp_upserted_wo_headers u
            JOIN tmp_stg_wo_headers s ON s.pemakaian_id = u.pemakaian_id,
                 jsonb_array_elements(s.items_payload) AS item_elem
            WHERE s.items_payload IS NOT NULL AND jsonb_typeof(s.items_payload) = 'array'
        )
        INSERT INTO inventory.wo_lensa_list (
            header_id,
            material_id,
            material_desc,
            qty_pemakaian,
            uom,
            created_at
        )
        SELECT
            ui.header_id,
            COALESCE(
                ma.material_code,
                NULLIF(TRIM(COALESCE(ui.item_elem->>'material_id', ui.item_elem->>'ID MATERIAL')), '')
            ),
            NULLIF(TRIM(COALESCE(ui.item_elem->>'material_desc', ui.item_elem->>'NAMA MATERIAL')), ''),
            COALESCE(NULLIF(REGEXP_REPLACE(COALESCE(ui.item_elem->>'qty_pemakaian', ui.item_elem->>'QTY PEMAKAIAN', '0')::text, '[^0-9]', '', 'g'), '')::INT, 0),
            NULLIF(TRIM(COALESCE(ui.item_elem->>'uom', ui.item_elem->>'SATUAN')), ''),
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

    -- 7. Update status staging
    UPDATE etl.stg_wo_lensa_raw
    SET status = 'PROCESSED', processed_at = NOW()
    WHERE batch_id = p_batch_id;

    -- 8. Retensi otomatis > 90 hari (FAILED dipertahankan untuk audit)
    DELETE FROM etl.stg_wo_lensa_raw
    WHERE status = 'PROCESSED' AND created_at < NOW() - INTERVAL '90 days';

EXCEPTION WHEN OTHERS THEN
    p_error_count := 1;
    UPDATE etl.stg_wo_lensa_raw
    SET status = 'FAILED', error_message = SQLERRM, processed_at = NOW()
    WHERE batch_id = p_batch_id;
    RAISE WARNING '[ELT-WO-LENSA] Batch % failed: %', p_batch_id, SQLERRM;
END;
$procedure$;

REVOKE ALL ON PROCEDURE inventory.sp_process_stg_wo_lensa(uuid, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON PROCEDURE inventory.sp_process_stg_wo_lensa(uuid, integer, integer) TO imam, mtms_app;

-- 4. K-PRO ELT Staging SP: preserve FAILED import_jobs during 90-day retention (AGENTS.md §1.9)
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

    -- 1. Hitung total baris mentah di staging untuk job ini
    SELECT COUNT(*) INTO p_total_staging
    FROM etl.staging_data_kpro_raw
    WHERE job_id = p_job_id;

    IF p_total_staging = 0 THEN
        p_compwork_upserted := 0;
        RETURN;
    END IF;

    -- 2. Transformasi, filter COMPWORK, dan atomic UPSERT langsung ke public.data_kpro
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
            NULLIF(TRIM(raw_data ->> 'PRODUCT'), '') AS product,
            NULLIF(TRIM(raw_data ->> 'JENIS_PRODUCT'), '') AS jenis_product,
            NULLIF(TRIM(raw_data ->> 'CUSTOMER_NAME'), '') AS customer_name,
            NULLIF(TRIM(raw_data ->> 'CUSTOMER_ADDRESS'), '') AS customer_address,
            NULLIF(TRIM(raw_data ->> 'NO_HP'), '') AS no_hp,

            etl.fn_safe_cast_float(raw_data ->> 'LATITUDE_INS') AS latitude_ins,
            etl.fn_safe_cast_float(raw_data ->> 'LONGITUDE_INS') AS longitude_ins,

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

            etl.fn_safe_cast_float(raw_data ->> 'LONG_INST_UT') AS long_inst_ut,
            etl.fn_safe_cast_float(raw_data ->> 'LAT_INST_UT') AS lat_inst_ut,
            etl.fn_safe_cast_float(raw_data ->> 'LONG_RETAG_UT') AS long_retag_ut,
            etl.fn_safe_cast_float(raw_data ->> 'LAT_RETAG_UT') AS lat_retag_ut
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

    -- 3. Hapus staging untuk job ini
    DELETE FROM etl.staging_data_kpro_raw
    WHERE job_id = p_job_id;

    -- 4. Update ringkasan metrik pada etl.import_jobs
    UPDATE etl.import_jobs
    SET
        status = 'COMPLETED',
        total_rows = p_total_staging,
        processed_rows = p_total_staging,
        success_rows = p_compwork_upserted,
        error_rows = p_error_count,
        finished_at = clock_timestamp()
    WHERE id = p_job_id;

    -- 5. Catat riwayat upload ke etl.upload_logs
    INSERT INTO etl.upload_logs (table_name, last_updated_at, updated_by, created_at)
    VALUES ('data_kpro', NOW(), 1, NOW());

    -- 6. Retensi otomatis 90 hari (FAILED dipertahankan untuk audit investigasi)
    DELETE FROM etl.import_jobs
    WHERE finished_at < NOW() - INTERVAL '90 days'
      AND status <> 'FAILED';

    DELETE FROM etl.upload_logs
    WHERE created_at < NOW() - INTERVAL '90 days';
END;
$procedure$;

REVOKE ALL ON PROCEDURE etl.sp_process_kpro_staging(bigint, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON PROCEDURE etl.sp_process_kpro_staging(bigint, integer, integer, integer) TO imam, mtms_app;

-- 5. Archival SP: Also enforce 90-day ETL log & PROCESSED staging retention
CREATE OR REPLACE PROCEDURE inventory.sp_archive_old_inventory_records(
    IN p_cutoff_months integer DEFAULT 6,
    IN p_prune_log_days integer DEFAULT 60
)
LANGUAGE plpgsql
AS $procedure$
DECLARE
    v_cutoff_date    DATE;
    v_log_cutoff     TIMESTAMPTZ;
    v_etl_cutoff     TIMESTAMPTZ;
    v_wo_count       INTEGER := 0;
    v_out_count      INTEGER := 0;
    v_log_count      INTEGER := 0;
    v_etl_prune_cnt  INTEGER := 0;
    v_row_cnt        INTEGER := 0;
BEGIN
    v_cutoff_date := (CURRENT_DATE - (p_cutoff_months || ' months')::INTERVAL)::DATE;
    v_log_cutoff := CURRENT_TIMESTAMP - (p_prune_log_days || ' days')::INTERVAL;
    v_etl_cutoff := CURRENT_TIMESTAMP - INTERVAL '90 days';

    -- 1. Archive reconciled WO Lensa records older than cutoff date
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

    -- 2. Archive reconciled Out Lensa records older than cutoff date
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

    -- 3. Prune transient scraper logs
    DELETE FROM inventory.scraper_cronjob_log
    WHERE timestamp < v_log_cutoff;
    GET DIAGNOSTICS v_log_count = ROW_COUNT;

    -- 4. Prune PROCESSED ETL staging & logs older than 90 days (preserve FAILED for audit)
    DELETE FROM etl.stg_out_lensa_raw
    WHERE status = 'PROCESSED' AND created_at < v_etl_cutoff;
    GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
    v_etl_prune_cnt := v_etl_prune_cnt + v_row_cnt;

    DELETE FROM etl.stg_wo_lensa_raw
    WHERE status = 'PROCESSED' AND created_at < v_etl_cutoff;
    GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
    v_etl_prune_cnt := v_etl_prune_cnt + v_row_cnt;

    DELETE FROM etl.stg_scmt_nte_raw
    WHERE status = 'PROCESSED' AND created_at < v_etl_cutoff;
    GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
    v_etl_prune_cnt := v_etl_prune_cnt + v_row_cnt;

    DELETE FROM etl.import_jobs
    WHERE finished_at < v_etl_cutoff AND status <> 'FAILED';
    GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
    v_etl_prune_cnt := v_etl_prune_cnt + v_row_cnt;

    DELETE FROM etl.upload_logs
    WHERE created_at < v_etl_cutoff;
    GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
    v_etl_prune_cnt := v_etl_prune_cnt + v_row_cnt;

    RAISE NOTICE 'Archival complete: % WO headers, % Out Lensa headers archived; % scraper logs pruned; % ETL records pruned.',
        v_wo_count, v_out_count, v_log_count, v_etl_prune_cnt;
END;
$procedure$;

REVOKE ALL ON PROCEDURE inventory.sp_archive_old_inventory_records(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON PROCEDURE inventory.sp_archive_old_inventory_records(integer, integer) TO imam, mtms_app;
