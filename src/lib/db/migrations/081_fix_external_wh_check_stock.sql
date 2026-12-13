-- ============================================================================
-- Migration: 081_fix_external_wh_check_stock.sql
-- Description:
-- Mengembalikan check_stock = false pada gudang eksternal/Area (Sby Kebalen & Vendors)
-- yang sebelumnya ikut ter-backfill menjadi true oleh migrasi 074
-- (UPDATE inventory.mas_wh SET check_stock = true WHERE check_stock IS NULL).
--
-- Gudang Area/eksternal tidak memiliki saldo stok di inventory.stock_balance,
-- sehingga check_stock = true menyebabkan dropdown material di CreateTagModal kosong
-- dan penutupan InOut Tag gagal.
--
-- Rollback:
--   UPDATE inventory.mas_wh
--   SET check_stock = true, updated_at = NOW()
--   WHERE branch = 'Area' OR name IN ('Sby Kebalen', 'Vendors');
-- ============================================================================

UPDATE inventory.mas_wh
SET check_stock = false,
    updated_at = NOW()
WHERE (branch = 'Area' OR name IN ('Sby Kebalen', 'Vendors'))
  AND check_stock IS DISTINCT FROM false;
