-- ============================================================================
-- Migration 099: Add missing Foreign Key indexes identified in perf audit
--
-- Missing FK indexes detected via pg_constraint inspection:
--   1. inventory.return_material_header (nik_teknisi) -> hr.technicians(nik)
--   2. inventory.rekon_used_header (nik_teknisi)      -> hr.technicians(nik)
--   3. hr.employees (branch_id)                       -> hr.branches(id)
--
-- Impact:
--   Avoids sequential scans on FK joins and delete/update checks across
--   return_material_header, rekon_used_header, and hr.employees.
--
-- Rollback:
--   DROP INDEX IF EXISTS inventory.idx_return_material_header_nik_teknisi;
--   DROP INDEX IF EXISTS inventory.idx_rekon_used_header_nik_teknisi;
--   DROP INDEX IF EXISTS hr.idx_employees_branch_id;
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_return_material_header_nik_teknisi
    ON inventory.return_material_header (nik_teknisi);

CREATE INDEX IF NOT EXISTS idx_rekon_used_header_nik_teknisi
    ON inventory.rekon_used_header (nik_teknisi);

CREATE INDEX IF NOT EXISTS idx_employees_branch_id
    ON hr.employees (branch_id);
