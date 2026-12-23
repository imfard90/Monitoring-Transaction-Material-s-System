-- ============================================================================
-- Migration: 084_nte_enable_11_scmt_endpoints_and_drop_witel_ccan.sql
-- Description:
-- Fokus cakupan sync SCMT ke 11 endpoint resmi (6 TIF + 5 CCAN/Telkom SO):
-- 1. Lepas referensi FK dari 'ta_witel_ccan_sby_utara' ke NULL (tanpa menghapus
--    SN maupun log transaksi; detail lokasi SCMT tetap utuh di location_code /
--    location_description / asal_code / tujuan_code), lalu hapus baris
--    'ta_witel_ccan_sby_utara' dari mas_address_nte.
-- 2. Aktifkan scmt_location_id dan sync_enabled = TRUE untuk:
--    - ta_so_ccan_bojonegoro_wh (88795783)
--    - ta_so_ccan_tuban_wh      (88795609)
-- ============================================================================

-- 1. Lepas parent hierarchy yang menunjuk ke ta_witel_ccan_sby_utara
UPDATE nte_inventory.mas_address_nte
SET parent_address = NULL
WHERE parent_address = 'ta_witel_ccan_sby_utara'
   OR address_name IN ('ta_so_ccan_bambe_wh', 'ta_so_ccan_gresik_wh', 'ta_so_ccan_lamongan_wh', 'ta_so_ccan_bojonegoro_wh', 'ta_so_ccan_tuban_wh');

-- 2. Lepas FK dari mas_sn_nte & log_transaction_header secara aman (NO DELETE SN/LOG)
UPDATE nte_inventory.mas_sn_nte
SET address = NULL
WHERE address = 'ta_witel_ccan_sby_utara';

UPDATE nte_inventory.mas_sn_nte
SET last_warehouse_address = NULL
WHERE last_warehouse_address = 'ta_witel_ccan_sby_utara';

UPDATE nte_inventory.log_transaction_header
SET asal = NULL
WHERE asal = 'ta_witel_ccan_sby_utara';

UPDATE nte_inventory.log_transaction_header
SET tujuan = NULL
WHERE tujuan = 'ta_witel_ccan_sby_utara';

-- 3. Hapus ta_witel_ccan_sby_utara dari master address
DELETE FROM nte_inventory.mas_address_nte
WHERE address_name = 'ta_witel_ccan_sby_utara';

-- 4. Aktifkan ID & sync_enabled untuk CCAN Bojonegoro & Tuban
UPDATE nte_inventory.mas_address_nte
SET
    scmt_location_id   = 88795783,
    scmt_location_code = 'WH-230601-172250-970812000',
    parent_address     = NULL,
    sync_enabled       = TRUE
WHERE address_name = 'ta_so_ccan_bojonegoro_wh';

UPDATE nte_inventory.mas_address_nte
SET
    scmt_location_id   = 88795609,
    scmt_location_code = 'WH-230601-172250-648848000',
    parent_address     = NULL,
    sync_enabled       = TRUE
WHERE address_name = 'ta_so_ccan_tuban_wh';
