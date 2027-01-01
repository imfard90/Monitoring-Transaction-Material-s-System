-- ============================================================================
-- Migration 100: Add missing FK index on inventory.stock_policy(designator_id)
--
-- Missing FK index detected via pg_constraint inspection:
--   inventory.stock_policy (designator_id) -> inventory.materials(id)
--   (`stock_policy_warehouse_id_designator_id_key` leads with warehouse_id).
--
-- Impact:
--   Enables fast index lookups on material FK checks/deletes/joins without
--   scanning the full stock_policy table.
--
-- Rollback:
--   DROP INDEX IF EXISTS inventory.idx_stock_policy_designator_id;
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_stock_policy_designator_id
    ON inventory.stock_policy (designator_id);
