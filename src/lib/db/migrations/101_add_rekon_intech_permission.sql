-- Migration: Add granular RBAC permission for Rekon Intech menu
-- Purpose: Separates menu & submission access for /form/rekon-intech from Rekon Lensa.
--          Default is disabled for all non-SuperUser roles so Admins explicitly grant
--          `rekon_intech:create` via Manajemen Pengguna -> Matriks Wewenang Role.
-- Rollback:
--   DELETE FROM auth.role_permissions
--   WHERE permission_id IN (SELECT id FROM auth.permissions WHERE permission_key = 'rekon_intech:create');
--   DELETE FROM auth.permissions WHERE permission_key = 'rekon_intech:create';
--   UPDATE auth.permissions SET description = 'Melakukan rekonsiliasi Intech & Lensa' WHERE permission_key = 'rekon:create';

INSERT INTO auth.permissions (permission_key, module, description)
VALUES (
    'rekon_intech:create',
    'TRANSAKSI',
    'Mengakses menu & melakukan rekonsiliasi manual Intech (Form Rekon Intech)'
)
ON CONFLICT (permission_key) DO UPDATE SET
    module = EXCLUDED.module,
    description = EXCLUDED.description;

UPDATE auth.permissions
SET description = 'Melakukan rekonsiliasi Lensa (Form Rekon Lensa)'
WHERE permission_key = 'rekon:create';
