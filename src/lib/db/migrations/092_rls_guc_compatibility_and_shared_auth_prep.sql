-- Migration 092: RLS GUC Compatibility (mtms_app & Better Auth) + Shared Auth Schema (MTMS-NEXIS)
--
-- Tujuan:
--   1. Memperbaiki deadlock policy Migrasi 017 pada `auth.*` agar Better Auth (`pool`),
--      API Key Auth (`/api/v1/stock`), dan manajemen pengguna berjalan normal di bawah `mtms_app`,
--      sambil mempertahankan `FORCE ROW LEVEL SECURITY` dan isolasi ketat terhadap `nexis_app`/`PUBLIC`.
--   2. Memperbaiki policy `inventory.*` dan `hr.*` agar mendukung mode GUC terstruktur (`app.rls_strict`,
--      `app.scope_all`, `app.warehouse_ids`, `app.is_admin`, `app.worker_mode`) dari `db.ts`, sekaligus
--      aman saat `app.rls_strict` belum disetel pada route yang sedang dimigrasi bertahap.
--   3. Menyiapkan fondasi skema Shared Auth lintas aplikasi MTMS & NEXIS:
--      - `auth.applications` (master aplikasi: MTMS, NEXIS)
--      - `auth.user_app_access` (mapping akses user per aplikasi + backfill user eksisting ke MTMS)
--      - Kolom `app_scope` / `app_code` pada `auth.roles`, `auth.permissions`, `auth.user_scopes`,
--        dan `auth.auth_audit_logs`
--      - View aman `auth.v_shared_user_identity` tanpa mengekspos `api_key`, password, atau secret MFA.
--
-- Rollback (jika diperlukan):
--   - Restore policy Migrasi 017 bila diperlukan dan drop view/tabel baru `auth.v_shared_user_identity`,
--     `auth.user_app_access`, `auth.applications` beserta fungsi helper RLS di `inventory`.

-- ============================================================================
-- 1. Fungsi Helper GUC RLS (Aman terhadap NULL, string kosong, worker, & scope_all)
-- ============================================================================
CREATE OR REPLACE FUNCTION inventory.rls_strict_enabled()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
AS $$
    SELECT COALESCE(NULLIF(TRIM(current_setting('app.rls_strict', true)), ''), 'false') = 'true';
$$;

CREATE OR REPLACE FUNCTION inventory.rls_is_worker_or_scope_all()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
AS $$
    SELECT
        COALESCE(NULLIF(TRIM(current_setting('app.worker_mode', true)), ''), 'false') = 'true'
        OR COALESCE(NULLIF(TRIM(current_setting('app.scope_all', true)), ''), 'false') = 'true';
$$;

CREATE OR REPLACE FUNCTION inventory.rls_can_access_warehouse(p_wh_id BIGINT)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
AS $$
    SELECT
        CASE
            WHEN NOT inventory.rls_strict_enabled() THEN TRUE
            WHEN inventory.rls_is_worker_or_scope_all() THEN TRUE
            WHEN p_wh_id IS NULL THEN FALSE
            WHEN NULLIF(TRIM(BOTH ',' FROM COALESCE(current_setting('app.warehouse_ids', true), '')), '') IS NULL THEN FALSE
            ELSE p_wh_id = ANY(
                string_to_array(
                    TRIM(BOTH ',' FROM current_setting('app.warehouse_ids', true)),
                    ','
                )::bigint[]
            )
        END;
$$;

CREATE OR REPLACE FUNCTION inventory.rls_is_authenticated()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
AS $$
    SELECT
        CASE
            WHEN NOT inventory.rls_strict_enabled() THEN TRUE
            WHEN inventory.rls_is_worker_or_scope_all() THEN TRUE
            WHEN NULLIF(TRIM(BOTH ',' FROM COALESCE(current_setting('app.warehouse_ids', true), '')), '') IS NOT NULL THEN TRUE
            WHEN NULLIF(TRIM(COALESCE(current_setting('app.current_user_id', true), '')), '') IS NOT NULL THEN TRUE
            ELSE FALSE
        END;
$$;

CREATE OR REPLACE FUNCTION inventory.rls_is_admin_or_worker()
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
AS $$
    SELECT
        CASE
            WHEN NOT inventory.rls_strict_enabled() THEN TRUE
            WHEN COALESCE(NULLIF(TRIM(current_setting('app.worker_mode', true)), ''), 'false') = 'true' THEN TRUE
            WHEN COALESCE(NULLIF(TRIM(current_setting('app.is_admin', true)), ''), 'false') = 'true' THEN TRUE
            ELSE FALSE
        END;
$$;

REVOKE EXECUTE ON FUNCTION inventory.rls_strict_enabled() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION inventory.rls_is_worker_or_scope_all() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION inventory.rls_can_access_warehouse(BIGINT) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION inventory.rls_is_authenticated() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION inventory.rls_is_admin_or_worker() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION inventory.rls_strict_enabled() TO imam, mtms_app;
GRANT EXECUTE ON FUNCTION inventory.rls_is_worker_or_scope_all() TO imam, mtms_app;
GRANT EXECUTE ON FUNCTION inventory.rls_can_access_warehouse(BIGINT) TO imam, mtms_app;
GRANT EXECUTE ON FUNCTION inventory.rls_is_authenticated() TO imam, mtms_app;
GRANT EXECUTE ON FUNCTION inventory.rls_is_admin_or_worker() TO imam, mtms_app;

-- ============================================================================
-- 2. Perbaiki Policy `auth.*` agar Better Auth & API Auth Berjalan di `mtms_app`
--    (Tetap `FORCE ROW LEVEL SECURITY`; `PUBLIC` & `nexis_app` tidak punya akses)
-- ============================================================================
DROP POLICY IF EXISTS auth_user_self ON auth."user";
DROP POLICY IF EXISTS auth_user_self_update ON auth."user";
DROP POLICY IF EXISTS auth_user_mtms_app_all ON auth."user";
CREATE POLICY auth_user_mtms_app_all ON auth."user"
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_account_self ON auth.account;
DROP POLICY IF EXISTS auth_account_self_all ON auth.account;
DROP POLICY IF EXISTS auth_account_mtms_app_all ON auth.account;
CREATE POLICY auth_account_mtms_app_all ON auth.account
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_mfa_self ON auth.user_mfa_devices;
DROP POLICY IF EXISTS auth_mfa_devices_mtms_app_all ON auth.user_mfa_devices;
CREATE POLICY auth_mfa_devices_mtms_app_all ON auth.user_mfa_devices
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_verification_self ON auth.verification;
DROP POLICY IF EXISTS auth_verification_mtms_app_all ON auth.verification;
CREATE POLICY auth_verification_mtms_app_all ON auth.verification
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

-- Perketat tabel auth 048/060 agar eksplisit `TO mtms_app` (tidak lagi `PUBLIC`)
DROP POLICY IF EXISTS auth_session_all ON auth.session;
DROP POLICY IF EXISTS auth_session_mtms_app_all ON auth.session;
CREATE POLICY auth_session_mtms_app_all ON auth.session
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS twofactor_all ON auth."twoFactor";
DROP POLICY IF EXISTS twofactor_mtms_app_all ON auth."twoFactor";
CREATE POLICY twofactor_mtms_app_all ON auth."twoFactor"
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS user_trusted_devices_all ON auth.user_trusted_devices;
DROP POLICY IF EXISTS user_trusted_devices_mtms_app_all ON auth.user_trusted_devices;
CREATE POLICY user_trusted_devices_mtms_app_all ON auth.user_trusted_devices
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

-- ============================================================================
-- 3. Perbarui Policy `inventory.*` & `hr.*` untuk GUC + Scope All + Worker Mode
--    (Policy `*_nexis_readonly` tetap utuh dari Migrasi 091)
-- ============================================================================
DO $$
DECLARE
    v_tbl TEXT;
    v_wh_scoped_tables TEXT[] := ARRAY[
        'sap_out_header',
        'stock_balance',
        'stock_movement',
        'stock_policy',
        'return_material_header'
    ];
    v_other_inv_tables TEXT[] := ARRAY[
        'sap_out_items',
        'return_material_items',
        'transaction_used_header',
        'transaction_used_item',
        'inout_tag_header',
        'inout_tag_items',
        'wo_lensa_header',
        'wo_lensa_list',
        'out_lensa_ref_header',
        'out_lensa_ref_list',
        'rekon_used_header',
        'rekon_used_list',
        'materials',
        'mas_wh',
        'vendor_tracking'
    ];
BEGIN
    FOREACH v_tbl IN ARRAY v_wh_scoped_tables
    LOOP
        IF to_regclass('inventory.' || v_tbl) IS NULL THEN
            CONTINUE;
        END IF;
        EXECUTE format('DROP POLICY IF EXISTS inventory_wh_scoped_select ON inventory.%I', v_tbl);
        EXECUTE format(
            'CREATE POLICY inventory_wh_scoped_select ON inventory.%I FOR SELECT TO mtms_app USING (inventory.rls_can_access_warehouse(warehouse_id::bigint))',
            v_tbl
        );
        EXECUTE format('DROP POLICY IF EXISTS inventory_write_all ON inventory.%I', v_tbl);
        EXECUTE format(
            'CREATE POLICY inventory_write_all ON inventory.%I FOR ALL TO mtms_app USING (inventory.rls_can_access_warehouse(warehouse_id::bigint)) WITH CHECK (inventory.rls_can_access_warehouse(warehouse_id::bigint))',
            v_tbl
        );
    END LOOP;

    FOREACH v_tbl IN ARRAY v_other_inv_tables
    LOOP
        IF to_regclass('inventory.' || v_tbl) IS NULL THEN
            CONTINUE;
        END IF;
        EXECUTE format('DROP POLICY IF EXISTS inventory_items_select ON inventory.%I', v_tbl);
        EXECUTE format('DROP POLICY IF EXISTS inventory_header_select ON inventory.%I', v_tbl);
        EXECUTE format('DROP POLICY IF EXISTS inventory_master_select ON inventory.%I', v_tbl);
        EXECUTE format('DROP POLICY IF EXISTS inventory_mtms_app_select ON inventory.%I', v_tbl);
        EXECUTE format('DROP POLICY IF EXISTS inventory_write_all ON inventory.%I', v_tbl);
        EXECUTE format(
            'CREATE POLICY inventory_mtms_app_select ON inventory.%I FOR SELECT TO mtms_app USING (inventory.rls_is_authenticated())',
            v_tbl
        );
        EXECUTE format(
            'CREATE POLICY inventory_write_all ON inventory.%I FOR ALL TO mtms_app USING (inventory.rls_is_authenticated()) WITH CHECK (inventory.rls_is_authenticated())',
            v_tbl
        );
    END LOOP;
END $$;

DROP POLICY IF EXISTS inventory_master_select ON inventory._migration_log;
DROP POLICY IF EXISTS inventory_migration_log_select ON inventory._migration_log;
CREATE POLICY inventory_migration_log_select ON inventory._migration_log
    FOR SELECT TO mtms_app USING (inventory.rls_is_authenticated());

-- HR tables (`hr_read_all` + `hr_admin_write` mendukung `app.rls_strict` + `worker_mode`)
DO $$
DECLARE
    v_tbl TEXT;
    v_hr_tables TEXT[] := ARRAY[
        'bizpart',
        'branches',
        'employees',
        'levels',
        'mitras',
        'positions',
        'sto_to_sa',
        'technicians',
        'witel'
    ];
BEGIN
    FOREACH v_tbl IN ARRAY v_hr_tables
    LOOP
        EXECUTE format('DROP POLICY IF EXISTS hr_read_all ON hr.%I', v_tbl);
        EXECUTE format(
            'CREATE POLICY hr_read_all ON hr.%I FOR SELECT TO mtms_app USING (inventory.rls_is_authenticated())',
            v_tbl
        );
    END LOOP;
END $$;

DROP POLICY IF EXISTS hr_admin_write ON hr.employees;
CREATE POLICY hr_admin_write ON hr.employees
    FOR ALL TO mtms_app USING (inventory.rls_is_admin_or_worker()) WITH CHECK (inventory.rls_is_admin_or_worker());

DROP POLICY IF EXISTS hr_admin_write ON hr.technicians;
CREATE POLICY hr_admin_write ON hr.technicians
    FOR ALL TO mtms_app USING (inventory.rls_is_admin_or_worker()) WITH CHECK (inventory.rls_is_admin_or_worker());

-- ============================================================================
-- 4. Persiapan Skema Shared Auth Lintas Aplikasi (MTMS & NEXIS)
-- ============================================================================
-- 4.1 Master Aplikasi
CREATE TABLE IF NOT EXISTS auth.applications (
    app_code VARCHAR(32) PRIMARY KEY,
    app_name VARCHAR(120) NOT NULL,
    base_url TEXT,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO auth.applications (app_code, app_name, base_url, is_active, description)
VALUES
    (
        'MTMS',
        'Monitoring Transaction Material''s System (MTMS)',
        'https://mtms-app.credea.biz.id',
        TRUE,
        'Aplikasi operasional gudang, mutasi, rekon material, NTE, dan monitoring K-PRO/Lensa.'
    ),
    (
        'NEXIS',
        'Network Enablement & Exchange Intelligence System (NEXIS)',
        NULL,
        TRUE,
        'Aplikasi analisis proyek, SAP finance tree, proactive PID, dan Lensa posting.'
    )
ON CONFLICT (app_code) DO UPDATE SET
    app_name = EXCLUDED.app_name,
    description = EXCLUDED.description;

-- 4.2 Akses Pengguna per Aplikasi (1 Identitas `auth."user"`, Hak Masuk Terpisah per App)
CREATE TABLE IF NOT EXISTS auth.user_app_access (
    id BIGSERIAL PRIMARY KEY,
    user_nik VARCHAR(20) NOT NULL,
    app_code VARCHAR(32) NOT NULL REFERENCES auth.applications(app_code) ON UPDATE CASCADE ON DELETE CASCADE,
    is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    default_role_id INT REFERENCES auth.roles(id) ON DELETE SET NULL,
    notes TEXT,
    granted_by VARCHAR(20),
    granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_user_app_access_nik_app UNIQUE (user_nik, app_code)
);

CREATE INDEX IF NOT EXISTS idx_user_app_access_app_enabled
    ON auth.user_app_access (app_code, is_enabled, user_nik);

-- Backfill aman: seluruh user eksisting otomatis memiliki entitlement ke MTMS
INSERT INTO auth.user_app_access (user_nik, app_code, is_enabled, granted_by)
SELECT
    TRIM(u.nik),
    'MTMS',
    COALESCE(u.is_active, TRUE),
    'migration_092'
FROM auth."user" u
WHERE NULLIF(TRIM(u.nik), '') IS NOT NULL
ON CONFLICT (user_nik, app_code) DO NOTHING;

-- 4.3 Perluasan Kolom `app_scope` / `app_code` (Backward-Compatible dengan Kode Existing)
ALTER TABLE auth.roles
    ADD COLUMN IF NOT EXISTS app_scope VARCHAR(32) NOT NULL DEFAULT 'SHARED';
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_auth_roles_app_scope') THEN
        ALTER TABLE auth.roles
            ADD CONSTRAINT chk_auth_roles_app_scope
            CHECK (app_scope IN ('SHARED', 'MTMS', 'NEXIS'));
    END IF;
END $$;

ALTER TABLE auth.permissions
    ADD COLUMN IF NOT EXISTS app_scope VARCHAR(32) NOT NULL DEFAULT 'MTMS';
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_auth_permissions_app_scope') THEN
        ALTER TABLE auth.permissions
            ADD CONSTRAINT chk_auth_permissions_app_scope
            CHECK (app_scope IN ('SHARED', 'MTMS', 'NEXIS'));
    END IF;
END $$;

UPDATE auth.permissions
SET app_scope = 'SHARED'
WHERE permission_key IN ('dashboard:view', 'users:view', 'users:manage');

ALTER TABLE auth.user_scopes
    ADD COLUMN IF NOT EXISTS app_code VARCHAR(32) NOT NULL DEFAULT 'MTMS';
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_auth_user_scopes_app_code') THEN
        ALTER TABLE auth.user_scopes
            ADD CONSTRAINT fk_auth_user_scopes_app_code
            FOREIGN KEY (app_code) REFERENCES auth.applications(app_code)
            ON UPDATE CASCADE ON DELETE RESTRICT;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_user_scopes_nik_app_active
    ON auth.user_scopes (user_nik, app_code, valid_from, valid_until);

ALTER TABLE auth.auth_audit_logs
    ADD COLUMN IF NOT EXISTS app_code VARCHAR(32) NOT NULL DEFAULT 'MTMS';
CREATE INDEX IF NOT EXISTS idx_auth_audit_logs_app_created
    ON auth.auth_audit_logs (app_code, created_at DESC);

-- 4.4 View Identitas Bersama Non-Sensitif (Tanpa `api_key`, `appr_api`, Password, atau Secret MFA)
CREATE OR REPLACE VIEW auth.v_shared_user_identity
WITH (security_barrier = true)
AS
SELECT
    u.id,
    u.nik,
    u.name,
    u.email,
    COALESCE(u.is_active, FALSE) AS is_active,
    COALESCE(u."twoFactorEnabled", FALSE) AS two_factor_enabled,
    u."createdAt" AS created_at,
    u."updatedAt" AS updated_at
FROM auth."user" u;

-- 4.5 RLS & Privilege untuk Tabel Baru + Akses Shared Auth Terisolasi bagi `nexis_app`
ALTER TABLE auth.applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.applications FORCE ROW LEVEL SECURITY;
ALTER TABLE auth.user_app_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE auth.user_app_access FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS auth_applications_mtms_app_all ON auth.applications;
CREATE POLICY auth_applications_mtms_app_all ON auth.applications
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_applications_nexis_select ON auth.applications;
CREATE POLICY auth_applications_nexis_select ON auth.applications
    FOR SELECT TO nexis_app USING (is_active = true);

DROP POLICY IF EXISTS auth_user_app_access_mtms_app_all ON auth.user_app_access;
CREATE POLICY auth_user_app_access_mtms_app_all ON auth.user_app_access
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_user_app_access_nexis_select ON auth.user_app_access;
CREATE POLICY auth_user_app_access_nexis_select ON auth.user_app_access
    FOR SELECT TO nexis_app USING (app_code = 'NEXIS' AND is_enabled = true);

-- Izinkan `nexis_app` membaca katalog role/permission SHARED/NEXIS & scope NEXIS (tetap terisolasi dari MTMS)
DROP POLICY IF EXISTS auth_roles_nexis_select ON auth.roles;
CREATE POLICY auth_roles_nexis_select ON auth.roles
    FOR SELECT TO nexis_app USING (app_scope IN ('SHARED', 'NEXIS'));

DROP POLICY IF EXISTS auth_permissions_nexis_select ON auth.permissions;
CREATE POLICY auth_permissions_nexis_select ON auth.permissions
    FOR SELECT TO nexis_app USING (app_scope IN ('SHARED', 'NEXIS'));

DROP POLICY IF EXISTS auth_role_permissions_nexis_select ON auth.role_permissions;
CREATE POLICY auth_role_permissions_nexis_select ON auth.role_permissions
    FOR SELECT TO nexis_app USING (true);

DROP POLICY IF EXISTS auth_user_scopes_nexis_select ON auth.user_scopes;
CREATE POLICY auth_user_scopes_nexis_select ON auth.user_scopes
    FOR SELECT TO nexis_app USING (app_code = 'NEXIS');

DROP POLICY IF EXISTS auth_audit_logs_all ON auth.auth_audit_logs;
DROP POLICY IF EXISTS auth_audit_logs_mtms_app_all ON auth.auth_audit_logs;
CREATE POLICY auth_audit_logs_mtms_app_all ON auth.auth_audit_logs
    FOR ALL TO mtms_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS auth_audit_logs_nexis_insert ON auth.auth_audit_logs;
CREATE POLICY auth_audit_logs_nexis_insert ON auth.auth_audit_logs
    FOR INSERT TO nexis_app WITH CHECK (app_code = 'NEXIS');

-- Grants untuk tabel & view Shared Auth
GRANT SELECT, INSERT, UPDATE, DELETE ON auth.applications, auth.user_app_access TO mtms_app;
GRANT SELECT ON auth.v_shared_user_identity TO mtms_app;
GRANT USAGE, SELECT ON SEQUENCE auth.user_app_access_id_seq TO mtms_app;

GRANT USAGE ON SCHEMA auth TO nexis_app;
GRANT SELECT ON auth.applications, auth.user_app_access, auth.roles, auth.permissions, auth.role_permissions, auth.user_scopes, auth.v_shared_user_identity TO nexis_app;
GRANT INSERT ON auth.auth_audit_logs TO nexis_app;
GRANT USAGE, SELECT ON SEQUENCE auth.auth_audit_logs_id_seq TO nexis_app;
