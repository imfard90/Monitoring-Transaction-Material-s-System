-- ============================================================================
-- Migration: 083_nte_inventory_extend_owner_and_scmt_statuses.sql
-- Description:
-- Melengkapi nilai lookup hasil audit batch 3.533 SN dari SCMT:
-- 1. Menambah nilai enum_owner ('telkom akses').
-- 2. Menambah status asli SCMT di mas_status_nte ('ONDELIVERY REFURBISHED', 'READY TO DISMANTLE').
-- 3. Mengizinkan status 'COMPLETED' pada log_transaction_header.
-- 4. Menambah 3 item baru yang ditemukan di SCMT ke mas_item_nte.
-- ============================================================================

ALTER TYPE nte_inventory.enum_owner ADD VALUE IF NOT EXISTS 'telkom akses';

INSERT INTO nte_inventory.mas_status_nte
    (status_code, display_label, status_group, is_stock_available, sort_order, description)
VALUES
    ('ONDELIVERY REFURBISHED', 'On Delivery Refurbished', 'in_transit', FALSE, 55, 'Dalam pengiriman unit refurbished antar gudang'),
    ('READY TO DISMANTLE',     'Ready to Dismantle',      'installed',  FALSE, 75, 'Unit masih tercatat di pelanggan dan siap dismantle')
ON CONFLICT (status_code) DO UPDATE SET
    display_label      = EXCLUDED.display_label,
    status_group       = EXCLUDED.status_group,
    is_stock_available = EXCLUDED.is_stock_available,
    sort_order         = EXCLUDED.sort_order,
    description        = EXCLUDED.description;

ALTER TABLE nte_inventory.log_transaction_header
    DROP CONSTRAINT IF EXISTS log_transaction_header_status_check;

ALTER TABLE nte_inventory.log_transaction_header
    ADD CONSTRAINT log_transaction_header_status_check CHECK (
        status IN (
            'draft', 'request', 'approve', 'cancel',
            'approved', 'submitted', 'dismantled', 'cancelled',
            'COMPLETED', 'completed'
        )
    );

INSERT INTO nte_inventory.mas_item_nte
    (type, merek, type_sn, item_description, scmt_product_id, scmt_product_code, is_active, updated_at)
VALUES
    ('L2SW', 'FIBERHOME', 'FH S5800-28F-S AC', 'L2SW_FIBERHOME_FH S5800-28F-S AC', NULL, '40L2SW1FH10', TRUE, NOW()),
    ('ONT',  'HUAWEI',    'HG8245W5-6T',       'ONT_HUAWEI HG8245W5-6T',            NULL, '20ONT1HW14',  TRUE, NOW()),
    ('SFP',  'PINS',      '10G 10 KM',         'SFP 10G 10 KM',                     NULL, '21SFPPINS05', TRUE, NOW())
ON CONFLICT (item_description) DO UPDATE SET
    scmt_product_code = COALESCE(nte_inventory.mas_item_nte.scmt_product_code, EXCLUDED.scmt_product_code),
    is_active         = TRUE,
    updated_at        = NOW();
