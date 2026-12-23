-- ============================================================================
-- Migration: 082_nte_inventory_scmt_modular_schema.sql
-- Description:
-- Memperbaiki struktur modular (PK & FK ketat) schema nte_inventory agar
-- selaras dengan data real SCMT NTE/ONT (779 SN / 43 produk / 9 gudang + log
-- histori terdeduplikasi) tanpa menghapus SN existing.
--
-- Catatan:
-- - Tidak menghapus baris mas_sn_nte maupun log_transaction_header/items lama.
-- - Menggunakan tabel lookup modular mas_status_nte untuk status asli SCMT.
-- - Menambah FK item_id -> mas_item_nte(id) pada mas_sn_nte & log_transaction_items,
--   FK sn_id -> mas_sn_nte(id) dengan ON DELETE RESTRICT pada log_transaction_items,
--   serta constraint UNIQUE (id_transaksi, sn_id) dan index (sn_id, trx_created_at DESC).
-- ============================================================================

-- ============================================================
-- 1. MASTER STATUS ASLI NTE (MODULAR LOOKUP TABLE)
-- ============================================================
CREATE TABLE IF NOT EXISTS nte_inventory.mas_status_nte (
    status_code         VARCHAR(30) PRIMARY KEY,
    display_label       VARCHAR(50) NOT NULL,
    status_group        VARCHAR(20) NOT NULL CHECK (
        status_group IN ('available', 'in_transit', 'allocated', 'technician', 'unavailable', 'installed')
    ),
    is_stock_available  BOOLEAN NOT NULL DEFAULT FALSE,
    sort_order          SMALLINT NOT NULL DEFAULT 0,
    description         TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO nte_inventory.mas_status_nte
    (status_code, display_label, status_group, is_stock_available, sort_order, description)
VALUES
    ('AVAILABLE',       'Available',       'available',   TRUE,  10, 'Stok reguler siap pakai di gudang'),
    ('AVAILABLE ASSET', 'Available Asset', 'available',   TRUE,  20, 'Stok asset siap pakai di gudang'),
    ('ALLOCATED',       'Allocated',       'allocated',   FALSE, 30, 'Sudah diajukan/dialokasikan ke teknisi (submitted)'),
    ('ONPROCESS',       'On Process',      'allocated',   FALSE, 40, 'Dalam proses transaksi draft di gudang'),
    ('ONDELIVERY',      'On Delivery',     'in_transit',  FALSE, 50, 'Dalam transit transfer antar gudang (belum IDO Receiving)'),
    ('INTECHNICIAN',    'In Technician',   'technician',  FALSE, 60, 'Sudah diterima/dipegang teknisi'),
    ('INSTALLED',       'Installed',       'installed',   FALSE, 70, 'Sudah terpasang di pelanggan'),
    ('UNAVAILABLE',     'Unavailable',     'unavailable', FALSE, 80, 'Tidak tersedia / retur dismantle belum siap pakai')
ON CONFLICT (status_code) DO UPDATE SET
    display_label      = EXCLUDED.display_label,
    status_group       = EXCLUDED.status_group,
    is_stock_available = EXCLUDED.is_stock_available,
    sort_order         = EXCLUDED.sort_order,
    description        = EXCLUDED.description;

-- ============================================================
-- 2. PERAPIHAN MASTER ITEM (mas_item_nte) + MAPPING SCMT
-- ============================================================
-- Hapus duplikat katalog murni (hanya jika belum direferensikan oleh SN existing)
DELETE FROM nte_inventory.mas_item_nte i
WHERE i.id IN (16, 54, 74)
  AND NOT EXISTS (
      SELECT 1 FROM nte_inventory.mas_sn_nte sn
      WHERE sn.item_description = i.item_description
        AND i.id NOT IN (21, 58)
  );

-- Pastikan deskripsi sisa duplikat rapi (ONT_HUAWEI_HG8145X6-10 -> id=58 HUAWEI, AP_MESH_FIBERHOME_SR1021E -> id=21)
UPDATE nte_inventory.mas_item_nte
SET type = 'ADD ON', merek = 'MESH WIFI', type_sn = 'FIBERHOME_SR1021E', updated_at = NOW()
WHERE id = 21;

UPDATE nte_inventory.mas_item_nte
SET type = 'ONT', merek = 'HUAWEI', type_sn = 'HG8145X6-10', updated_at = NOW()
WHERE id = 58;

ALTER TABLE nte_inventory.mas_item_nte
    ADD COLUMN IF NOT EXISTS scmt_product_id INTEGER,
    ADD COLUMN IF NOT EXISTS scmt_product_code VARCHAR(80);

-- Tambah unique constraint pada item_description & id/kode SCMT
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_mas_item_nte_item_description') THEN
        ALTER TABLE nte_inventory.mas_item_nte
            ADD CONSTRAINT uq_mas_item_nte_item_description UNIQUE (item_description);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_mas_item_nte_scmt_product_id') THEN
        ALTER TABLE nte_inventory.mas_item_nte
            ADD CONSTRAINT uq_mas_item_nte_scmt_product_id UNIQUE (scmt_product_id);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_mas_item_nte_scmt_product_code') THEN
        ALTER TABLE nte_inventory.mas_item_nte
            ADD CONSTRAINT uq_mas_item_nte_scmt_product_code UNIQUE (scmt_product_code);
    END IF;
END $$;

-- Upsert seluruh 43 produk yang ditemukan pada 9 endpoint SCMT (32 existing + 11 baru)
INSERT INTO nte_inventory.mas_item_nte
    (type, merek, type_sn, item_description, scmt_product_id, scmt_product_code, is_active, updated_at)
VALUES
    -- 11 item baru dari SCMT 9 endpoint
    ('ONT',  'FIBERHOME',        'FH AN 5261 DC 10G',     'FH AN 5261 DC 10G',               1178,  '20ONTFH08',               TRUE, NOW()),
    ('L2SW', 'ZTE',              'SFP_10G_15KM-ZTE',      'L2SW-SFP-SFP_10G_15KM-ZTE',       16990, '21SFPZTE01',              TRUE, NOW()),
    ('L2SW', 'FIBERHOME',        'S4820-28T-GF-AC',       'L2SW_L2SW 1G FH S4820-28T-GF-AC', 12375, '22L2SWFIBERHOME41',       TRUE, NOW()),
    ('ONT',  'ZTE',              'F 839 DC',              'ONT_ZTE_F 839 DC',                1008,  '50ONT1ZT20',              TRUE, NOW()),
    ('ONT',  'ZTE',              'F609',                  'ONT_ZTE_F609',                    85,    '50ONT1ZT12',              TRUE, NOW()),
    ('ONT',  'ZTE',              'F829AC',                'ONT_ZTE_F829AC',                  18,    '50ONT1ZT11',              TRUE, NOW()),
    ('ONT',  'ZTE',              'F939DC_DUAL_HOMING',    'ONT_ZTE_F939DC_DUAL_HOMING',      10079, '20ONTZTE08',              TRUE, NOW()),
    ('SFP',  'ZTE',              'COMBO 10 G (OLT)',      'SFP ZTE COMBO 10 G (OLT)',        1278,  '21ZTSFP10',               TRUE, NOW()),
    ('SFP',  'ZTE',              'UPLINK_ONT_10G-ZTE',    'SFP-UPLINK_ONT_10G-ZTE',          17873, '21SFP-UPLINK_ONT_10G-ZTE',TRUE, NOW()),
    ('SFP',  'HUAWEI',           'COMBO_10G_OLT',         'SFP_HW_COMBO_10G_OLT',            10343, '21SFPHUAWEI01',           TRUE, NOW()),
    ('SFP',  'TRANSCEIVER ASIA', 'SFP 1G 10 KM',          'SFP_SFP 1G 10 KM',                12405, '21SFPTRANSCEIVER ASIA07', TRUE, NOW()),
    -- 32 item existing yang cocok item_description (backfill scmt_product_id & scmt_product_code)
    ('ACCESS POINT (AP)', 'CISCO',     'AIR-AP1832I-F-K9',    'AP_CISCO_AIR-AP1832I-F-K9',     559,   '60APCIS06',       TRUE, NOW()),
    ('ACCESS POINT (AP)', 'CISCO',     'AIR-CAP3502I-C-K9',   'AP_CISCO_AIR-CAP3502I-C-K9',    498,   '60APCIS03',       TRUE, NOW()),
    ('ACCESS POINT (AP)', 'CISCO',     'C9105AXI-F',          'AP_CISCO_C9105AXI-F',           1377,  '60APCIS23',       TRUE, NOW()),
    ('ACCESS POINT (AP)', 'HUAWEI',    'AIRENGINE5761-11',    'AP_HUAWEI_AIRENGINE5761-11',    1427,  '60APHUA06',       TRUE, NOW()),
    ('ADD ON',            'MESH WIFI', 'ZTE H196A V9',        'AP_MESH ZTE H196A V9',          1417,  '60APMES01',       TRUE, NOW()),
    ('ADD ON',            'IP CAM',    'Azustar_WM - 03',     'IP_Camera_Azustar_WM - 03',     905,   '23INART09',       TRUE, NOW()),
    ('ONT',               'FIBERHOME', 'HG6145D2',            'ONT_FIBERHOME_HG6145D2',        1407,  '20ONTFH09',       TRUE, NOW()),
    ('ONT',               'FIBERHOME', 'HG6145F',             'ONT_FIBERHOME_HG6145F',         1159,  '20ONTFH04',       TRUE, NOW()),
    ('ONT',               'FIBERHOME', 'HG6145F1',            'ONT_FIBERHOME_HG6145F1',        10292, '2ONTFIBERHOME20', TRUE, NOW()),
    ('ONT',               'FIBERHOME', 'HG6245N',             'ONT_FIBERHOME_HG6245N',         1088,  '50ONT1FH18',      TRUE, NOW()),
    ('ONT',               'HUAWEI',    'HG8145V5',            'ONT_HUAWEI_HG8145V5',           1158,  '20ONTHW03',       TRUE, NOW()),
    ('ONT',               'HUAWEI',    'HG8145X6-10',         'ONT_HUAWEI_HG8145X6-10',        10291, '2ONTHUAWEI100',   TRUE, NOW()),
    ('ONT',               'HUAWEI',    'HG8245H',             'ONT_HUAWEI_HG8245H',            478,   '50ONT1HW11',      TRUE, NOW()),
    ('ONT',               'HUAWEI',    'HG8245H5',            'ONT_HUAWEI_HG8245H5',           667,   '50ONT1HW13',      TRUE, NOW()),
    ('ONT',               'HUAWEI',    'MA 5822',             'ONT_HUAWEI_MA 5822',            1007,  '50ONT1HW18',      TRUE, NOW()),
    ('ONT',               'NOKIA',     'G-2425G-A',           'ONT_NOKIA_G-2425G-A',           1160,  '20ONTNK05',       TRUE, NOW()),
    ('ONT',               'NOKIA',     'G240WF',              'ONT_NOKIA_G240WF',              537,   '50ONT1NK01',      TRUE, NOW()),
    ('ONT',               'NOKIA',     'G240WL',              'ONT_NOKIA_G240WL',              1017,  '50ONT1NK02',      TRUE, NOW()),
    ('ONT',               'ZTE',       'F609',                'ONT_ZTE_F609_V5.3',             518,   '50ONT1ZT17',      TRUE, NOW()),
    ('ONT',               'ZTE',       'F660',                'ONT_ZTE_F660',                  10,    '50ONT1ZT03',      TRUE, NOW()),
    ('ONT',               'ZTE',       'F670',                'ONT_ZTE_F670',                  568,   '50ONT1ZT18',      TRUE, NOW()),
    ('ONT',               'ZTE',       'F670 V2.0',           'ONT_ZTE_F670 V2.0',             1087,  '50ONT1ZT21',      TRUE, NOW()),
    ('ONT',               'ZTE',       'F670L',               'ONT_ZTE_F670L',                 1157,  '20ONTZTE02',      TRUE, NOW()),
    ('ONT',               'ZTE',       'F672Y',               'ONT_ZTE_F672Y',                 11970, '2ONTZTE25',       TRUE, NOW()),
    ('ADD ON',            'PLC',       'TL-PA7017 KIT',       'PLC TL-PA7017 KIT',             1247,  '40TPLCTPL08',     TRUE, NOW()),
    ('ADD ON',            'PLC',       'TL-PA4010KIT',        'PLC_TL-PA4010KIT',              707,   '50TPLCTPL02',     TRUE, NOW()),
    ('STB',               'FIBERHOME', 'FIBERHOME_HG680-P',   'SetTopBoxIPTV_FIBERHOME_HG680-P', 527, '50STBIFH01',      TRUE, NOW()),
    ('STB',               'FIBERHOME', 'FIBERHOME_HG680FJ',   'SetTopBoxIPTV_FIBERHOME_HG680FJ', 1227,'30STBIFH01',      TRUE, NOW()),
    ('STB',               'ZTE',       'ZTE_B860H',           'SetTopBoxIPTV_ZTE_B860H',       477,   '50STBIZT05',      TRUE, NOW()),
    ('STB',               'HUAWEI',    'HUAWEI_EC6108V9',     'SetTopBox_HUAWEI_EC6108V9',     90,    '50STBIHW05',      TRUE, NOW()),
    ('STB',               'ZTE',       'ZTE_ZX10_B866F_V1.1', 'SetTopBox_ZTE_ZX10_B866F_V1.1', 10030, 'ZTESTB3',         TRUE, NOW()),
    ('ADD ON',            'WIFI EXTENDER', 'EW-7438RPN',      'WIFI_EXTENDER_EW-7438RPN',      698,   '50EDMWFE01',      TRUE, NOW())
ON CONFLICT (item_description) DO UPDATE SET
    scmt_product_id   = EXCLUDED.scmt_product_id,
    scmt_product_code = EXCLUDED.scmt_product_code,
    is_active         = TRUE,
    updated_at        = NOW();

-- ============================================================
-- 3. PERBAIKAN MASTER ADDRESS (mas_address_nte) + HIERARKI SCMT
-- ============================================================
ALTER TABLE nte_inventory.mas_address_nte
    ADD COLUMN IF NOT EXISTS scmt_location_id BIGINT,
    ADD COLUMN IF NOT EXISTS scmt_location_code VARCHAR(80),
    ADD COLUMN IF NOT EXISTS parent_address VARCHAR(50),
    ADD COLUMN IF NOT EXISTS sync_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_mas_address_nte_scmt_location_id') THEN
        ALTER TABLE nte_inventory.mas_address_nte
            ADD CONSTRAINT uq_mas_address_nte_scmt_location_id UNIQUE (scmt_location_id);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_mas_address_nte_scmt_location_code') THEN
        ALTER TABLE nte_inventory.mas_address_nte
            ADD CONSTRAINT uq_mas_address_nte_scmt_location_code UNIQUE (scmt_location_code);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mas_address_nte_parent_address_fkey') THEN
        ALTER TABLE nte_inventory.mas_address_nte
            ADD CONSTRAINT mas_address_nte_parent_address_fkey
            FOREIGN KEY (parent_address) REFERENCES nte_inventory.mas_address_nte(address_name)
            ON UPDATE CASCADE ON DELETE SET NULL;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_mas_address_nte_parent ON nte_inventory.mas_address_nte(parent_address);
CREATE INDEX IF NOT EXISTS idx_mas_address_nte_sync_enabled ON nte_inventory.mas_address_nte(sync_enabled) WHERE sync_enabled = TRUE;

-- Backfill ID & kode lokasi SCMT untuk 9 endpoint + induk CCAN + kode SO CCAN Bojonegoro/Tuban
UPDATE nte_inventory.mas_address_nte SET scmt_location_id = 95987176, scmt_location_code = 'TIFDISTRICT30500', parent_address = NULL, sync_enabled = TRUE WHERE address_name = 'tif_district_lamongan_wh';
UPDATE nte_inventory.mas_address_nte SET scmt_location_id = 95987498, scmt_location_code = 'TIFSO30501', parent_address = 'tif_district_lamongan_wh', sync_enabled = TRUE WHERE address_name = 'tif_so_bambe_wh';
UPDATE nte_inventory.mas_address_nte SET scmt_location_id = 95987596, scmt_location_code = 'TIFSO30502', parent_address = 'tif_district_lamongan_wh', sync_enabled = TRUE WHERE address_name = 'tif_so_bojonegoro_wh';
UPDATE nte_inventory.mas_address_nte SET scmt_location_id = 95988020, scmt_location_code = 'TIFSO30503', parent_address = 'tif_district_lamongan_wh', sync_enabled = TRUE WHERE address_name = 'tif_so_gresik_wh';
UPDATE nte_inventory.mas_address_nte SET scmt_location_id = 95988272, scmt_location_code = 'TIFSO30504', parent_address = 'tif_district_lamongan_wh', sync_enabled = TRUE WHERE address_name = 'tif_so_lamongan_wh';
UPDATE nte_inventory.mas_address_nte SET scmt_location_id = 95988004, scmt_location_code = 'TIFSO30505', parent_address = 'tif_district_lamongan_wh', sync_enabled = TRUE WHERE address_name = 'tif_so_tuban_wh';

UPDATE nte_inventory.mas_address_nte SET scmt_location_id = 88720812, scmt_location_code = 'WH-230516-162248-778', parent_address = NULL, sync_enabled = FALSE WHERE address_name = 'ta_witel_ccan_sby_utara';
UPDATE nte_inventory.mas_address_nte SET scmt_location_id = 88795857, scmt_location_code = 'WH-230601-172251-103375000', parent_address = 'ta_witel_ccan_sby_utara', sync_enabled = TRUE WHERE address_name = 'ta_so_ccan_bambe_wh';
UPDATE nte_inventory.mas_address_nte SET scmt_location_id = 88795797, scmt_location_code = 'WH-230601-172250-978388000', parent_address = 'ta_witel_ccan_sby_utara', sync_enabled = TRUE WHERE address_name = 'ta_so_ccan_gresik_wh';
UPDATE nte_inventory.mas_address_nte SET scmt_location_id = 88795689, scmt_location_code = 'WH-230601-172250-797409000', parent_address = 'ta_witel_ccan_sby_utara', sync_enabled = TRUE WHERE address_name = 'ta_so_ccan_lamongan_wh';
UPDATE nte_inventory.mas_address_nte SET scmt_location_code = 'WH-230601-172250-970812000', parent_address = 'ta_witel_ccan_sby_utara' WHERE address_name = 'ta_so_ccan_bojonegoro_wh';
UPDATE nte_inventory.mas_address_nte SET scmt_location_code = 'WH-230601-172250-648848000', parent_address = 'ta_witel_ccan_sby_utara' WHERE address_name = 'ta_so_ccan_tuban_wh';

-- ============================================================
-- 4. UPGRADE TABEL HEADER LOG TRANSAKSI (MODULAR & FLEXIBLE)
-- ============================================================
ALTER TABLE nte_inventory.log_transaction_header
    ALTER COLUMN id_transaksi TYPE VARCHAR(120),
    ALTER COLUMN type_transaksi TYPE VARCHAR(60),
    ALTER COLUMN asal DROP NOT NULL,
    ALTER COLUMN tujuan DROP NOT NULL,
    ALTER COLUMN status TYPE VARCHAR(30),
    ALTER COLUMN created_by TYPE VARCHAR(100);

ALTER TABLE nte_inventory.log_transaction_header
    DROP CONSTRAINT IF EXISTS log_transaction_header_status_check;

ALTER TABLE nte_inventory.log_transaction_header
    ADD CONSTRAINT log_transaction_header_status_check CHECK (
        status IN ('draft', 'request', 'approve', 'cancel', 'approved', 'submitted', 'dismantled', 'cancelled')
    );

ALTER TABLE nte_inventory.log_transaction_header
    ADD COLUMN IF NOT EXISTS source_system VARCHAR(20) NOT NULL DEFAULT 'MTMS',
    ADD COLUMN IF NOT EXISTS asal_type VARCHAR(20) CHECK (asal_type IS NULL OR asal_type IN ('WAREHOUSE', 'TECHNICIAN', 'CUSTOMER')),
    ADD COLUMN IF NOT EXISTS asal_code VARCHAR(80),
    ADD COLUMN IF NOT EXISTS asal_name VARCHAR(150),
    ADD COLUMN IF NOT EXISTS tujuan_type VARCHAR(20) CHECK (tujuan_type IS NULL OR tujuan_type IN ('WAREHOUSE', 'TECHNICIAN', 'CUSTOMER')),
    ADD COLUMN IF NOT EXISTS tujuan_code VARCHAR(80),
    ADD COLUMN IF NOT EXISTS tujuan_name VARCHAR(150),
    ADD COLUMN IF NOT EXISTS scan_status VARCHAR(20),
    ADD COLUMN IF NOT EXISTS approved_by VARCHAR(100),
    ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS raw_created_at TIMESTAMPTZ;

UPDATE nte_inventory.log_transaction_header
SET
    source_system = 'MTMS',
    asal_type = COALESCE(asal_type, 'WAREHOUSE'),
    tujuan_type = COALESCE(tujuan_type, 'WAREHOUSE')
WHERE id_transaksi LIKE 'TAG-%';

CREATE INDEX IF NOT EXISTS idx_log_header_type ON nte_inventory.log_transaction_header(type_transaksi);
CREATE INDEX IF NOT EXISTS idx_log_header_source ON nte_inventory.log_transaction_header(source_system);

-- ============================================================
-- 5. UPGRADE TABEL BIG DATA SN (mas_sn_nte): FK STRICT & SNAPSHOT
-- ============================================================
ALTER TABLE nte_inventory.mas_sn_nte
    ADD COLUMN IF NOT EXISTS item_id BIGINT,
    ADD COLUMN IF NOT EXISTS last_warehouse_address VARCHAR(50),
    ADD COLUMN IF NOT EXISTS location_type VARCHAR(20) NOT NULL DEFAULT 'WAREHOUSE',
    ADD COLUMN IF NOT EXISTS location_code VARCHAR(80),
    ADD COLUMN IF NOT EXISTS location_description VARCHAR(150),
    ADD COLUMN IF NOT EXISTS scmt_item_id BIGINT,
    ADD COLUMN IF NOT EXISTS mac_address VARCHAR(32),
    ADD COLUMN IF NOT EXISTS status_sap VARCHAR(20),
    ADD COLUMN IF NOT EXISTS asset_number VARCHAR(50),
    ADD COLUMN IF NOT EXISTS sap_id BIGINT,
    ADD COLUMN IF NOT EXISTS purchase_reference VARCHAR(100),
    ADD COLUMN IF NOT EXISTS supplier VARCHAR(100),
    ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS warranty_start_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS warranty_expired_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS holder_type VARCHAR(20),
    ADD COLUMN IF NOT EXISTS holder_code VARCHAR(80),
    ADD COLUMN IF NOT EXISTS holder_name VARCHAR(150),
    ADD COLUMN IF NOT EXISTS last_trx_id VARCHAR(120),
    ADD COLUMN IF NOT EXISTS last_trx_type VARCHAR(60),
    ADD COLUMN IF NOT EXISTS last_trx_status VARCHAR(30),
    ADD COLUMN IF NOT EXISTS last_trx_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS source_system VARCHAR(20) NOT NULL DEFAULT 'MTMS',
    ADD COLUMN IF NOT EXISTS first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Backfill item_id dari mas_item_nte
UPDATE nte_inventory.mas_sn_nte sn
SET
    item_id = i.id,
    last_warehouse_address = COALESCE(sn.last_warehouse_address, sn.address),
    first_seen_at = COALESCE(sn.created_at, NOW())
FROM nte_inventory.mas_item_nte i
WHERE i.item_description = sn.item_description
  AND sn.item_id IS NULL;

-- Pastikan tidak ada item_id NULL sebelum SET NOT NULL
DO $$
DECLARE v_missing INT;
BEGIN
    SELECT count(*) INTO v_missing FROM nte_inventory.mas_sn_nte WHERE item_id IS NULL;
    IF v_missing > 0 THEN
        RAISE EXCEPTION 'Terdapat % baris mas_sn_nte tanpa padanan mas_item_nte', v_missing;
    END IF;
END $$;

ALTER TABLE nte_inventory.mas_sn_nte
    ALTER COLUMN item_id SET NOT NULL;

-- Konversi inventory_status ke VARCHAR(30) + FK ke mas_status_nte (status asli SCMT)
ALTER TABLE nte_inventory.mas_sn_nte
    ALTER COLUMN inventory_status DROP DEFAULT,
    ALTER COLUMN inventory_status TYPE VARCHAR(30) USING UPPER(inventory_status::text),
    ALTER COLUMN inventory_status SET NOT NULL,
    ALTER COLUMN inventory_status SET DEFAULT 'AVAILABLE';

-- Konversi condition_status ke VARCHAR(20) CHECK ('NORMAL','DAMAGE','REFURBISH')
ALTER TABLE nte_inventory.mas_sn_nte
    ALTER COLUMN condition_status DROP DEFAULT,
    ALTER COLUMN condition_status TYPE VARCHAR(20) USING UPPER(condition_status::text),
    ALTER COLUMN condition_status SET NOT NULL,
    ALTER COLUMN condition_status SET DEFAULT 'NORMAL';

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mas_sn_nte_item_id_fkey') THEN
        ALTER TABLE nte_inventory.mas_sn_nte
            ADD CONSTRAINT mas_sn_nte_item_id_fkey
            FOREIGN KEY (item_id) REFERENCES nte_inventory.mas_item_nte(id)
            ON UPDATE CASCADE ON DELETE RESTRICT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mas_sn_nte_inventory_status_fkey') THEN
        ALTER TABLE nte_inventory.mas_sn_nte
            ADD CONSTRAINT mas_sn_nte_inventory_status_fkey
            FOREIGN KEY (inventory_status) REFERENCES nte_inventory.mas_status_nte(status_code)
            ON UPDATE CASCADE ON DELETE RESTRICT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mas_sn_nte_condition_status_check') THEN
        ALTER TABLE nte_inventory.mas_sn_nte
            ADD CONSTRAINT mas_sn_nte_condition_status_check
            CHECK (condition_status IN ('NORMAL', 'DAMAGE', 'REFURBISH'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mas_sn_nte_location_type_check') THEN
        ALTER TABLE nte_inventory.mas_sn_nte
            ADD CONSTRAINT mas_sn_nte_location_type_check
            CHECK (location_type IN ('WAREHOUSE', 'TECHNICIAN', 'CUSTOMER'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mas_sn_nte_holder_type_check') THEN
        ALTER TABLE nte_inventory.mas_sn_nte
            ADD CONSTRAINT mas_sn_nte_holder_type_check
            CHECK (holder_type IS NULL OR holder_type IN ('WAREHOUSE', 'TECHNICIAN', 'CUSTOMER'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mas_sn_nte_last_warehouse_fkey') THEN
        ALTER TABLE nte_inventory.mas_sn_nte
            ADD CONSTRAINT mas_sn_nte_last_warehouse_fkey
            FOREIGN KEY (last_warehouse_address) REFERENCES nte_inventory.mas_address_nte(address_name)
            ON UPDATE CASCADE ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'mas_sn_nte_last_trx_id_fkey') THEN
        ALTER TABLE nte_inventory.mas_sn_nte
            ADD CONSTRAINT mas_sn_nte_last_trx_id_fkey
            FOREIGN KEY (last_trx_id) REFERENCES nte_inventory.log_transaction_header(id_transaksi)
            ON UPDATE CASCADE ON DELETE SET NULL;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_mas_sn_nte_scmt_item_id') THEN
        ALTER TABLE nte_inventory.mas_sn_nte
            ADD CONSTRAINT uq_mas_sn_nte_scmt_item_id UNIQUE (scmt_item_id);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_sn_nte_item_id ON nte_inventory.mas_sn_nte(item_id);
CREATE INDEX IF NOT EXISTS idx_sn_nte_last_wh ON nte_inventory.mas_sn_nte(last_warehouse_address);
CREATE INDEX IF NOT EXISTS idx_sn_nte_loc_type ON nte_inventory.mas_sn_nte(location_type);
CREATE INDEX IF NOT EXISTS idx_sn_nte_mac ON nte_inventory.mas_sn_nte(mac_address) WHERE mac_address IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sn_nte_holder_code ON nte_inventory.mas_sn_nte(holder_code) WHERE holder_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sn_nte_last_trx ON nte_inventory.mas_sn_nte(last_trx_id) WHERE last_trx_id IS NOT NULL;

-- ============================================================
-- 6. UPGRADE log_transaction_items: FK KETAT & FAST INDEX PER SN
-- ============================================================
ALTER TABLE nte_inventory.log_transaction_items
    ALTER COLUMN id_transaksi TYPE VARCHAR(120),
    ADD COLUMN IF NOT EXISTS sn_id BIGINT,
    ADD COLUMN IF NOT EXISTS item_id BIGINT,
    ADD COLUMN IF NOT EXISTS trx_created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ADD COLUMN IF NOT EXISTS condition_status VARCHAR(20),
    ADD COLUMN IF NOT EXISTS asset_status VARCHAR(20),
    ADD COLUMN IF NOT EXISTS scmt_log_index INTEGER;

UPDATE nte_inventory.log_transaction_items lti
SET
    sn_id = src.sn_id,
    item_id = src.item_id,
    trx_created_at = src.trx_created_at
FROM (
    SELECT
        lti2.id AS log_item_id,
        sn.id AS sn_id,
        COALESCE(mi.id, sn.item_id) AS item_id,
        COALESCE(h.created_at, lti2.created_at) AS trx_created_at
    FROM nte_inventory.log_transaction_items lti2
    JOIN nte_inventory.mas_sn_nte sn ON sn.serial_number = lti2.serial_number
    LEFT JOIN nte_inventory.log_transaction_header h ON h.id_transaksi = lti2.id_transaksi
    LEFT JOIN nte_inventory.mas_item_nte mi ON mi.item_description = lti2.item_description
    WHERE lti2.sn_id IS NULL OR lti2.item_id IS NULL
) src
WHERE lti.id = src.log_item_id;

DO $$
DECLARE v_missing_sn INT;
BEGIN
    SELECT count(*) INTO v_missing_sn FROM nte_inventory.log_transaction_items WHERE sn_id IS NULL OR item_id IS NULL;
    IF v_missing_sn > 0 THEN
        RAISE EXCEPTION 'Terdapat % baris log_transaction_items tanpa sn_id/item_id', v_missing_sn;
    END IF;
END $$;

ALTER TABLE nte_inventory.log_transaction_items
    ALTER COLUMN sn_id SET NOT NULL,
    ALTER COLUMN item_id SET NOT NULL;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'log_transaction_items_sn_id_fkey') THEN
        ALTER TABLE nte_inventory.log_transaction_items
            ADD CONSTRAINT log_transaction_items_sn_id_fkey
            FOREIGN KEY (sn_id) REFERENCES nte_inventory.mas_sn_nte(id)
            ON UPDATE CASCADE ON DELETE RESTRICT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'log_transaction_items_item_id_fkey') THEN
        ALTER TABLE nte_inventory.log_transaction_items
            ADD CONSTRAINT log_transaction_items_item_id_fkey
            FOREIGN KEY (item_id) REFERENCES nte_inventory.mas_item_nte(id)
            ON UPDATE CASCADE ON DELETE RESTRICT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_log_transaction_items_trx_sn') THEN
        ALTER TABLE nte_inventory.log_transaction_items
            ADD CONSTRAINT uq_log_transaction_items_trx_sn UNIQUE (id_transaksi, sn_id);
    END IF;
END $$;

-- Fast composite index untuk lookup log terbaru per SN (index-only/ordered scan)
CREATE INDEX IF NOT EXISTS idx_log_items_sn_trx_at
    ON nte_inventory.log_transaction_items (sn_id, trx_created_at DESC);
CREATE INDEX IF NOT EXISTS idx_log_items_item_id
    ON nte_inventory.log_transaction_items (item_id);

-- ============================================================
-- 7. TABEL WATERMARK / CHECKPOINT SYNC PER GUDANG
-- ============================================================
CREATE TABLE IF NOT EXISTS nte_inventory.sync_checkpoints (
    id              BIGSERIAL PRIMARY KEY,
    address_name    VARCHAR(50) NOT NULL UNIQUE
        REFERENCES nte_inventory.mas_address_nte(address_name) ON UPDATE CASCADE ON DELETE CASCADE,
    scmt_location_id BIGINT NOT NULL,
    total_sn        INTEGER NOT NULL DEFAULT 0,
    inserted_sn     INTEGER NOT NULL DEFAULT 0,
    updated_sn      INTEGER NOT NULL DEFAULT 0,
    new_log_headers INTEGER NOT NULL DEFAULT 0,
    new_log_items   INTEGER NOT NULL DEFAULT 0,
    status          VARCHAR(20) NOT NULL DEFAULT 'SUCCESS' CHECK (status IN ('SUCCESS', 'PARTIAL', 'FAILED')),
    error_message   TEXT,
    last_synced_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================
-- 8. GRANT PRIVILEGES TO ROLE imam
-- ============================================================
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA nte_inventory TO imam;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA nte_inventory TO imam;
