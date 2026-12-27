-- Migration 091: Enable Full RLS Across All Application Schemas & Create Least-Privilege App Roles
-- Memenuhi target audit Full RLS:
--   1. Mengaktifkan RLS pada seluruh 49 tabel yang masih OFF di schema auth (4), nte_inventory (9),
--      etl (8), public (2), commerce (11), finance (2), procurement (1), dan project (12) -> total 101/101 tabel.
--   2. Mengaktifkan FORCE ROW LEVEL SECURITY pada seluruh tabel auth (termasuk RBAC & session) agar
--      konsisten melindungi kredensial dan kebijakan akses.
--   3. Membuat role PostgreSQL non-superuser terpisah untuk runtime aplikasi:
--      - mtms_app  (aplikasi & worker MTMS)
--      - nexis_app (aplikasi & worker NEXIS pada database yang sama)
--      Role superuser `imam` TIDAK diturunkan (tetap sebagai role migrator/DBA/owner).
--   4. Menerapkan least-privilege GRANT + policy RLS per role (termasuk akses baca terbatas NEXIS
--      ke tabel referensi inventory/hr serta akses log scraper tanpa hak mutasi stok MTMS).
--
-- Catatan Operasional (Penting):
--   - Password role `mtms_app` dan `nexis_app` TIDAK disimpan di file SQL ini demi keamanan (§3.2).
--     Atur password via psql / post-deploy (lihat scripts/post-deploy/006_configure_app_role_passwords.md).
--   - `nexis_app` sudah kompatibel langsung untuk runtime NEXIS begitu password disetel.
--   - `mtms_app` siap secara role & grant, namun pengalihan DATABASE_URL MTMS dari `imam` ke `mtms_app`
--     wajib menunggu langkah penyuntikan GUC `app.*` di db.ts + penyesuaian policy pre-login Better Auth (017).
--
-- Rollback (jika diperlukan):
--   - Nonaktifkan RLS pada tabel tambahan bila mendesak, dan DROP POLICY / REVOKE dari mtms_app, nexis_app.
--   - Role `imam` tidak berubah sehingga seluruh operasi eksisting tidak terganggu.

-- ============================================================================
-- 1. Buat Role Aplikasi Non-Superuser (Tanpa Password Hardcoded)
-- ============================================================================
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mtms_app') THEN
        CREATE ROLE mtms_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexis_app') THEN
        CREATE ROLE nexis_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
    END IF;

    EXECUTE format('GRANT CONNECT ON DATABASE %I TO mtms_app, nexis_app', current_database());
END $$;

-- ============================================================================
-- 2. Schema auth: Tutup 4 Tabel RBAC & Seragamkan FORCE RLS (12/12)
-- ============================================================================
ALTER TABLE auth.roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.roles FORCE ROW LEVEL SECURITY;
ALTER TABLE auth.permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.permissions FORCE ROW LEVEL SECURITY;
ALTER TABLE auth.role_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.role_permissions FORCE ROW LEVEL SECURITY;
ALTER TABLE auth.user_scopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.user_scopes FORCE ROW LEVEL SECURITY;
ALTER TABLE auth.session FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS auth_roles_mtms_app_all ON auth.roles;
CREATE POLICY auth_roles_mtms_app_all ON auth.roles
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_permissions_mtms_app_all ON auth.permissions;
CREATE POLICY auth_permissions_mtms_app_all ON auth.permissions
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_role_permissions_mtms_app_all ON auth.role_permissions;
CREATE POLICY auth_role_permissions_mtms_app_all ON auth.role_permissions
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_user_scopes_mtms_app_all ON auth.user_scopes;
CREATE POLICY auth_user_scopes_mtms_app_all ON auth.user_scopes
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

-- ============================================================================
-- 3. Schema nte_inventory: Aktifkan RLS pada 9 Tabel yang Belum Terlindungi
-- ============================================================================
ALTER TABLE nte_inventory.log_transaction_header ENABLE ROW LEVEL SECURITY;
ALTER TABLE nte_inventory.log_transaction_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE nte_inventory.log_transaction_nte_backup ENABLE ROW LEVEL SECURITY;
ALTER TABLE nte_inventory.mas_address_nte ENABLE ROW LEVEL SECURITY;
ALTER TABLE nte_inventory.mas_item_nte ENABLE ROW LEVEL SECURITY;
ALTER TABLE nte_inventory.mas_owner_nte ENABLE ROW LEVEL SECURITY;
ALTER TABLE nte_inventory.mas_sn_nte ENABLE ROW LEVEL SECURITY;
ALTER TABLE nte_inventory.mas_status_nte ENABLE ROW LEVEL SECURITY;
ALTER TABLE nte_inventory.sync_checkpoints ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
    v_tbl TEXT;
    v_nte_tables TEXT[] := ARRAY[
        'log_transaction_header',
        'log_transaction_items',
        'log_transaction_nte_backup',
        'mas_address_nte',
        'mas_item_nte',
        'mas_owner_nte',
        'mas_sn_nte',
        'mas_status_nte',
        'sync_checkpoints'
    ];
BEGIN
    FOREACH v_tbl IN ARRAY v_nte_tables
    LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON nte_inventory.%I', v_tbl || '_mtms_app_all', v_tbl);
        EXECUTE format(
            'CREATE POLICY %I ON nte_inventory.%I FOR ALL TO mtms_app USING (true) WITH CHECK (true)',
            v_tbl || '_mtms_app_all',
            v_tbl
        );
    END LOOP;
END $$;

-- ============================================================================
-- 4. Schema public: Aktifkan RLS pada data_kpro & upload_logs
-- ============================================================================
ALTER TABLE public.data_kpro ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.upload_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS data_kpro_mtms_app_all ON public.data_kpro;
CREATE POLICY data_kpro_mtms_app_all ON public.data_kpro
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS public_upload_logs_mtms_app_all ON public.upload_logs;
CREATE POLICY public_upload_logs_mtms_app_all ON public.upload_logs
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

-- ============================================================================
-- 5. Schema etl: Aktifkan RLS pada 8 Tabel Sisa (Isolasi MTMS vs NEXIS)
-- ============================================================================
ALTER TABLE etl._nexis_migration_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE etl.import_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE etl.staging_data_kpro_raw ENABLE ROW LEVEL SECURITY;
ALTER TABLE etl.staging_data_pid_details_raw ENABLE ROW LEVEL SECURITY;
ALTER TABLE etl.staging_data_pid_raw ENABLE ROW LEVEL SECURITY;
ALTER TABLE etl.staging_data_rfc_material_raw ENABLE ROW LEVEL SECURITY;
ALTER TABLE etl.staging_data_sap_finance_tree_raw ENABLE ROW LEVEL SECURITY;
ALTER TABLE etl.upload_logs ENABLE ROW LEVEL SECURITY;

-- Log migrasi NEXIS: baca-saja untuk role aplikasi (penulisan hanya via migrator imam)
DROP POLICY IF EXISTS nexis_migration_log_app_select ON etl._nexis_migration_log;
CREATE POLICY nexis_migration_log_app_select ON etl._nexis_migration_log
    FOR SELECT TO nexis_app, mtms_app USING (true);

-- Tabel staging khusus MTMS
DROP POLICY IF EXISTS stg_kpro_raw_mtms_app_all ON etl.staging_data_kpro_raw;
CREATE POLICY stg_kpro_raw_mtms_app_all ON etl.staging_data_kpro_raw
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS stg_rfc_mat_raw_mtms_app_all ON etl.staging_data_rfc_material_raw;
CREATE POLICY stg_rfc_mat_raw_mtms_app_all ON etl.staging_data_rfc_material_raw
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

-- Tabel staging khusus NEXIS (MTMS hanya read-only bila perlu audit)
DROP POLICY IF EXISTS stg_pid_raw_nexis_app_all ON etl.staging_data_pid_raw;
CREATE POLICY stg_pid_raw_nexis_app_all ON etl.staging_data_pid_raw
    FOR ALL TO nexis_app USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS stg_pid_raw_mtms_app_select ON etl.staging_data_pid_raw;
CREATE POLICY stg_pid_raw_mtms_app_select ON etl.staging_data_pid_raw
    FOR SELECT TO mtms_app USING (true);

DROP POLICY IF EXISTS stg_pid_details_raw_nexis_app_all ON etl.staging_data_pid_details_raw;
CREATE POLICY stg_pid_details_raw_nexis_app_all ON etl.staging_data_pid_details_raw
    FOR ALL TO nexis_app USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS stg_pid_details_raw_mtms_app_select ON etl.staging_data_pid_details_raw;
CREATE POLICY stg_pid_details_raw_mtms_app_select ON etl.staging_data_pid_details_raw
    FOR SELECT TO mtms_app USING (true);

DROP POLICY IF EXISTS stg_sap_fin_raw_nexis_app_all ON etl.staging_data_sap_finance_tree_raw;
CREATE POLICY stg_sap_fin_raw_nexis_app_all ON etl.staging_data_sap_finance_tree_raw
    FOR ALL TO nexis_app USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS stg_sap_fin_raw_mtms_app_select ON etl.staging_data_sap_finance_tree_raw;
CREATE POLICY stg_sap_fin_raw_mtms_app_select ON etl.staging_data_sap_finance_tree_raw
    FOR SELECT TO mtms_app USING (true);

-- Tabel tracking job/upload bersama MTMS & NEXIS
DROP POLICY IF EXISTS etl_import_jobs_apps_all ON etl.import_jobs;
CREATE POLICY etl_import_jobs_apps_all ON etl.import_jobs
    FOR ALL TO mtms_app, nexis_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS etl_upload_logs_apps_all ON etl.upload_logs;
CREATE POLICY etl_upload_logs_apps_all ON etl.upload_logs
    FOR ALL TO mtms_app, nexis_app USING (true) WITH CHECK (true);

-- ============================================================================
-- 6. Schema commerce & finance: Aktifkan RLS (13 Tabel)
-- ============================================================================
ALTER TABLE commerce.customer ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.eviden_mattam_tiang ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.khs_headers ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.khs_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.mattam_tiang ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.mattam_tiang_detail ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.pid ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.pid_details ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.pid_map_portogram ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.pid_map_witel ENABLE ROW LEVEL SECURITY;
ALTER TABLE commerce.portofolio ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.cost_structure ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance.sap_finance_tree ENABLE ROW LEVEL SECURITY;

-- Tabel inti NEXIS: full read/write untuk nexis_app, read-only untuk mtms_app
DO $$
DECLARE
    v_tbl TEXT;
    v_nexis_commerce TEXT[] := ARRAY['pid', 'pid_details', 'pid_map_portogram', 'pid_map_witel'];
BEGIN
    FOREACH v_tbl IN ARRAY v_nexis_commerce
    LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON commerce.%I', v_tbl || '_nexis_app_all', v_tbl);
        EXECUTE format(
            'CREATE POLICY %I ON commerce.%I FOR ALL TO nexis_app USING (true) WITH CHECK (true)',
            v_tbl || '_nexis_app_all',
            v_tbl
        );
        EXECUTE format('DROP POLICY IF EXISTS %I ON commerce.%I', v_tbl || '_mtms_app_select', v_tbl);
        EXECUTE format(
            'CREATE POLICY %I ON commerce.%I FOR SELECT TO mtms_app USING (true)',
            v_tbl || '_mtms_app_select',
            v_tbl
        );
    END LOOP;
END $$;

DROP POLICY IF EXISTS sap_finance_tree_nexis_app_all ON finance.sap_finance_tree;
CREATE POLICY sap_finance_tree_nexis_app_all ON finance.sap_finance_tree
    FOR ALL TO nexis_app USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS sap_finance_tree_mtms_app_select ON finance.sap_finance_tree;
CREATE POLICY sap_finance_tree_mtms_app_select ON finance.sap_finance_tree
    FOR SELECT TO mtms_app USING (true);

-- Tabel commerce/finance lainnya (KHS, mattam_tiang, customer, portofolio, cost_structure)
DO $$
DECLARE
    v_tbl TEXT;
    v_other_commerce TEXT[] := ARRAY[
        'customer',
        'eviden_mattam_tiang',
        'khs_headers',
        'khs_items',
        'mattam_tiang',
        'mattam_tiang_detail',
        'portofolio'
    ];
BEGIN
    FOREACH v_tbl IN ARRAY v_other_commerce
    LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON commerce.%I', v_tbl || '_mtms_app_all', v_tbl);
        EXECUTE format(
            'CREATE POLICY %I ON commerce.%I FOR ALL TO mtms_app USING (true) WITH CHECK (true)',
            v_tbl || '_mtms_app_all',
            v_tbl
        );
        EXECUTE format('DROP POLICY IF EXISTS %I ON commerce.%I', v_tbl || '_nexis_app_select', v_tbl);
        EXECUTE format(
            'CREATE POLICY %I ON commerce.%I FOR SELECT TO nexis_app USING (true)',
            v_tbl || '_nexis_app_select',
            v_tbl
        );
    END LOOP;
END $$;

DROP POLICY IF EXISTS cost_structure_mtms_app_all ON finance.cost_structure;
CREATE POLICY cost_structure_mtms_app_all ON finance.cost_structure
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS cost_structure_nexis_app_select ON finance.cost_structure;
CREATE POLICY cost_structure_nexis_app_select ON finance.cost_structure
    FOR SELECT TO nexis_app USING (true);

-- ============================================================================
-- 7. Schema procurement & project: Aktifkan RLS pada 13 Tabel Sisa
-- ============================================================================
ALTER TABLE procurement.vendor ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS vendor_mtms_app_all ON procurement.vendor;
CREATE POLICY vendor_mtms_app_all ON procurement.vendor
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

ALTER TABLE project.approval_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE project.approval_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE project.boq_evidences ENABLE ROW LEVEL SECURITY;
ALTER TABLE project.list_of_lop ENABLE ROW LEVEL SECURITY;
ALTER TABLE project.lop_boq_headers ENABLE ROW LEVEL SECURITY;
ALTER TABLE project.lop_boq_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE project.lop_boq_real_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE project.lop_boq_realizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE project.progres_pekerjaan ENABLE ROW LEVEL SECURITY;
ALTER TABLE project.workflow_approval_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE project.workflow_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE project.workflow_transitions ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
    v_tbl TEXT;
    v_project_tables TEXT[] := ARRAY[
        'approval_assignments',
        'approval_logs',
        'boq_evidences',
        'list_of_lop',
        'lop_boq_headers',
        'lop_boq_items',
        'lop_boq_real_items',
        'lop_boq_realizations',
        'progres_pekerjaan',
        'workflow_approval_logs',
        'workflow_approvals',
        'workflow_transitions'
    ];
BEGIN
    FOREACH v_tbl IN ARRAY v_project_tables
    LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON project.%I', v_tbl || '_mtms_app_all', v_tbl);
        EXECUTE format(
            'CREATE POLICY %I ON project.%I FOR ALL TO mtms_app USING (true) WITH CHECK (true)',
            v_tbl || '_mtms_app_all',
            v_tbl
        );
    END LOOP;
END $$;

-- ============================================================================
-- 8. Policy Read-Only Lintas-Schema untuk nexis_app pada Referensi MTMS
--    (Agar NEXIS Lensa Posting & Worker berjalan tanpa menyentuh app.warehouse_ids)
-- ============================================================================
DROP POLICY IF EXISTS wo_lensa_header_nexis_readonly ON inventory.wo_lensa_header;
CREATE POLICY wo_lensa_header_nexis_readonly ON inventory.wo_lensa_header
    FOR SELECT TO nexis_app USING (true);

DROP POLICY IF EXISTS wo_lensa_list_nexis_readonly ON inventory.wo_lensa_list;
CREATE POLICY wo_lensa_list_nexis_readonly ON inventory.wo_lensa_list
    FOR SELECT TO nexis_app USING (true);

DROP POLICY IF EXISTS rekon_used_header_nexis_readonly ON inventory.rekon_used_header;
CREATE POLICY rekon_used_header_nexis_readonly ON inventory.rekon_used_header
    FOR SELECT TO nexis_app USING (true);

DROP POLICY IF EXISTS materials_nexis_readonly ON inventory.materials;
CREATE POLICY materials_nexis_readonly ON inventory.materials
    FOR SELECT TO nexis_app USING (true);

DROP POLICY IF EXISTS mas_wh_nexis_readonly ON inventory.mas_wh;
CREATE POLICY mas_wh_nexis_readonly ON inventory.mas_wh
    FOR SELECT TO nexis_app USING (true);

DROP POLICY IF EXISTS hr_branches_nexis_readonly ON hr.branches;
CREATE POLICY hr_branches_nexis_readonly ON hr.branches
    FOR SELECT TO nexis_app USING (true);

DROP POLICY IF EXISTS hr_technicians_nexis_readonly ON hr.technicians;
CREATE POLICY hr_technicians_nexis_readonly ON hr.technicians
    FOR SELECT TO nexis_app USING (true);

DROP POLICY IF EXISTS hr_employees_nexis_readonly ON hr.employees;
CREATE POLICY hr_employees_nexis_readonly ON hr.employees
    FOR SELECT TO nexis_app USING (true);

-- ============================================================================
-- 9. Matriks Privilege SQL (GRANT / REVOKE) Least-Privilege
-- ============================================================================
-- 9.1 Pastikan PUBLIC tidak memiliki akses tak sengaja pada schema aplikasi
REVOKE ALL ON SCHEMA auth, commerce, etl, finance, hr, inventory, nte_inventory, procurement, project, analytics FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA nte_inventory, etl, analytics, hr, project FROM PUBLIC;
REVOKE EXECUTE ON ALL PROCEDURES IN SCHEMA nte_inventory, etl, analytics, hr, project FROM PUBLIC;

-- Jaga hak eksplisit superuser/owner `imam`
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA nte_inventory, etl, analytics, hr, project TO imam;
GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA nte_inventory, etl, analytics, hr, project TO imam;

-- 9.2 Privileges untuk mtms_app (Operasional MTMS)
GRANT USAGE ON SCHEMA auth, commerce, etl, finance, hr, inventory, nte_inventory, procurement, project, analytics, public TO mtms_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA auth, hr, inventory, nte_inventory, procurement, project TO mtms_app;
-- Log migrasi bersifat read-only bagi runtime app
REVOKE INSERT, UPDATE, DELETE ON inventory._migration_log FROM mtms_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.data_kpro, public.upload_logs TO mtms_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON etl.import_jobs, etl.upload_logs, etl.staging_data_kpro_raw, etl.staging_data_rfc_material_raw, etl.stg_out_lensa_raw, etl.stg_wo_lensa_raw, etl.stg_scmt_nte_raw TO mtms_app;
GRANT SELECT ON etl._nexis_migration_log, etl.staging_data_pid_raw, etl.staging_data_pid_details_raw, etl.staging_data_sap_finance_tree_raw TO mtms_app;

GRANT SELECT ON ALL TABLES IN SCHEMA analytics TO mtms_app;
GRANT SELECT ON commerce.pid, commerce.pid_details, commerce.pid_map_portogram, commerce.pid_map_witel, finance.sap_finance_tree TO mtms_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON commerce.customer, commerce.eviden_mattam_tiang, commerce.khs_headers, commerce.khs_items, commerce.mattam_tiang, commerce.mattam_tiang_detail, commerce.portofolio, finance.cost_structure TO mtms_app;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA auth, commerce, etl, finance, hr, inventory, nte_inventory, procurement, project, public TO mtms_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA inventory, nte_inventory, analytics, hr, project TO mtms_app;
GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA inventory, nte_inventory, analytics, hr, project TO mtms_app;
GRANT EXECUTE ON PROCEDURE etl.sp_process_kpro_staging(bigint) TO mtms_app;
GRANT EXECUTE ON FUNCTION etl.fn_safe_cast_float(text) TO mtms_app;
GRANT EXECUTE ON FUNCTION etl.fn_safe_cast_smallint(text) TO mtms_app;
GRANT EXECUTE ON FUNCTION etl.fn_safe_cast_timestamptz(text) TO mtms_app;

-- 9.3 Privileges untuk nexis_app (Operasional NEXIS + Read-Only Referensi MTMS)
GRANT USAGE ON SCHEMA commerce, finance, etl, hr, inventory, public TO nexis_app;

-- Read/write penuh pada schema milik NEXIS
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA commerce, finance TO nexis_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON etl.import_jobs, etl.upload_logs, etl.staging_data_pid_raw, etl.staging_data_pid_details_raw, etl.staging_data_sap_finance_tree_raw TO nexis_app;
GRANT SELECT ON etl._nexis_migration_log TO nexis_app;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA commerce, finance, etl TO nexis_app;
GRANT EXECUTE ON PROCEDURE etl.sp_process_proactive_pid_staging(bigint) TO nexis_app;
GRANT EXECUTE ON PROCEDURE etl.sp_process_proactive_pid_details_staging(bigint) TO nexis_app;
GRANT EXECUTE ON PROCEDURE etl.sp_process_sap_finance_tree_staging(bigint) TO nexis_app;
GRANT EXECUTE ON FUNCTION etl.fn_clean_proactive_text(text) TO nexis_app;
GRANT EXECUTE ON FUNCTION etl.fn_is_pid_year_2026_or_later(text, text) TO nexis_app;
GRANT EXECUTE ON FUNCTION etl.fn_safe_cast_proactive_date(text) TO nexis_app;
GRANT EXECUTE ON FUNCTION etl.fn_safe_cast_proactive_numeric(text) TO nexis_app;
GRANT EXECUTE ON FUNCTION etl.fn_safe_cast_sap_date(text) TO nexis_app;
GRANT EXECUTE ON FUNCTION etl.fn_safe_cast_sap_numeric(text) TO nexis_app;

-- Read-only referensi lintas-schema MTMS + append log scraper untuk NEXIS
GRANT SELECT ON inventory.wo_lensa_header, inventory.wo_lensa_list, inventory.rekon_used_header, inventory.materials, inventory.mas_wh TO nexis_app;
GRANT SELECT, INSERT ON inventory.scraper_cronjob_log TO nexis_app;
GRANT USAGE, SELECT ON SEQUENCE inventory.scraper_cronjob_log_id_seq TO nexis_app;
GRANT SELECT ON hr.branches, hr.technicians, hr.employees TO nexis_app;
