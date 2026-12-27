-- Migration 094: Harden SECURITY DEFINER search_path, Add Missing FK/Perf Indexes, & Drop Legacy Unused Overload
--
-- Scope:
--   1. Set explicit `search_path` on all 6 `SECURITY DEFINER` stored procedures so object resolution
--      cannot be hijacked via caller search_path mutation (PostgreSQL security best practice).
--   2. Drop unused legacy 6-argument overload `inventory.sp_return_material(int, int, int, varchar, text, varchar)`
--      superseded by `inventory.sp_return_material(bigint, varchar, varchar)`.
--   3. Create indexes on unindexed foreign-key columns in `inventory`, `hr`, and `auth`.
--   4. Create functional/composite indexes to accelerate `hasil-rekon`, `out-lensa-ref`, `wo-lensa-ref`,
--      and `sap_out_header` pagination/join filters.
--   5. Refresh planner statistics (`ANALYZE`) on affected tables.
--
-- Rollback:
--   ALTER PROCEDURE <sig> RESET search_path;
--   DROP INDEX IF EXISTS ... (see individual index names below).

-- ============================================================================
-- 1. Pin `search_path` on all SECURITY DEFINER procedures
-- ============================================================================
ALTER PROCEDURE analytics.sp_refresh_analytics_mviews()
    SET search_path = analytics, etl, public, pg_temp;

ALTER PROCEDURE analytics.sp_refresh_lensa_mviews_safe()
    SET search_path = analytics, public, pg_temp;

ALTER PROCEDURE inventory.sp_process_stg_out_lensa(uuid)
    SET search_path = inventory, etl, public, pg_temp;

ALTER PROCEDURE inventory.sp_process_stg_wo_lensa(uuid)
    SET search_path = inventory, etl, public, pg_temp;

ALTER PROCEDURE nte_inventory.sp_process_scmt_nte_batch(uuid)
    SET search_path = nte_inventory, etl, public, pg_temp;

ALTER PROCEDURE nte_inventory.sp_record_scmt_sync_failure(character varying, character varying, character varying, text)
    SET search_path = nte_inventory, public, pg_temp;

-- ============================================================================
-- 2. Drop legacy unused overload of inventory.sp_return_material
-- ============================================================================
DROP PROCEDURE IF EXISTS inventory.sp_return_material(
    integer,
    integer,
    integer,
    character varying,
    text,
    character varying
);

-- ============================================================================
-- 3. Missing Foreign Key Indexes (inventory, hr, auth)
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_stock_movement_designator_id
    ON inventory.stock_movement (designator_id);

CREATE INDEX IF NOT EXISTS idx_warehouse_alias_warehouse_id
    ON inventory.warehouse_alias (warehouse_id);

CREATE INDEX IF NOT EXISTS idx_technicians_level_id
    ON hr.technicians (level_id);

CREATE INDEX IF NOT EXISTS idx_employees_level_id
    ON hr.employees (level_id);

CREATE INDEX IF NOT EXISTS idx_employees_bizpart_id
    ON hr.employees (bizpart_id);

CREATE INDEX IF NOT EXISTS idx_employees_mitra_id
    ON hr.employees (mitra_id);

CREATE INDEX IF NOT EXISTS idx_employees_position_id
    ON hr.employees (position_id);

CREATE INDEX IF NOT EXISTS idx_sto_to_sa_branch_id
    ON hr.sto_to_sa (branch_id);

CREATE INDEX IF NOT EXISTS idx_role_permissions_permission_id
    ON auth.role_permissions (permission_id);

CREATE INDEX IF NOT EXISTS idx_user_app_access_default_role_id
    ON auth.user_app_access (default_role_id);

CREATE INDEX IF NOT EXISTS idx_user_scopes_role_id
    ON auth.user_scopes (role_id);

CREATE INDEX IF NOT EXISTS idx_user_scopes_app_code
    ON auth.user_scopes (app_code);

-- ============================================================================
-- 4. Functional & Composite Query Performance Indexes
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_rekon_used_list_trim_out_sap
    ON inventory.rekon_used_list (TRIM(BOTH FROM out_sap));

CREATE INDEX IF NOT EXISTS idx_rekon_used_list_trim_designator_id
    ON inventory.rekon_used_list (TRIM(BOTH FROM designator_id));

CREATE INDEX IF NOT EXISTS idx_sap_out_header_trim_sap_number
    ON inventory.sap_out_header (TRIM(BOTH FROM sap_number));

CREATE INDEX IF NOT EXISTS idx_sap_out_header_wh_status_reqtime
    ON inventory.sap_out_header (warehouse_id, end_status, request_time DESC);

CREATE INDEX IF NOT EXISTS idx_wo_lensa_header_wh_date_pemakaian
    ON inventory.wo_lensa_header (nama_gudang, formatted_date DESC, pemakaian_id DESC);

CREATE INDEX IF NOT EXISTS idx_wo_lensa_header_date_pemakaian
    ON inventory.wo_lensa_header (formatted_date DESC, pemakaian_id DESC);

CREATE INDEX IF NOT EXISTS idx_out_lensa_ref_header_wh_date_desc
    ON inventory.out_lensa_ref_header (nama_gudang, formatted_date DESC);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
        EXECUTE $idx$
            CREATE INDEX IF NOT EXISTS idx_sap_out_header_search_trgm
            ON inventory.sap_out_header
            USING gin (
                (
                    COALESCE(request_id, '') || ' ' ||
                    COALESCE(id_reservasi, '') || ' ' ||
                    COALESCE(sap_number, '') || ' ' ||
                    COALESCE(nik_teknisi, '') || ' ' ||
                    COALESCE(id_trx, '')
                ) gin_trgm_ops
            )
        $idx$;
    END IF;
END $$;

-- ============================================================================
-- 5. Refresh planner statistics
-- ============================================================================
ANALYZE inventory.rekon_used_header;
ANALYZE inventory.rekon_used_list;
ANALYZE inventory.sap_out_header;
ANALYZE inventory.stock_movement;
ANALYZE inventory.wo_lensa_header;
ANALYZE inventory.out_lensa_ref_header;
ANALYZE inventory.warehouse_alias;
ANALYZE hr.technicians;
ANALYZE hr.employees;
ANALYZE auth.user_scopes;
