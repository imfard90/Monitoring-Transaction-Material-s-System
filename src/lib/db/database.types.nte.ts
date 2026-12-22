/**
 * NTE Inventory Schema Types
 * Extended types for nte_inventory.* tables (aligned with migrations 082-085).
 * These augment the generated database.types.ts DB interface via module augmentation.
 */

import type { ColumnType } from 'kysely';

type NteTimestamp = ColumnType<Date, Date | string, Date | string>;
type NteInt8 = ColumnType<string, bigint | number | string, bigint | number | string>;

export type NteInventoryEnumOwner = 'telkom' | 'tif' | 'tsel';
export type NteInventoryOwnerCode =
    | 'telkom'
    | 'tif'
    | 'tsel'
    | 'telkom akses'
    | 'fiberhome'
    | string;
export type NteInventoryEnumLocationType = 'warehouse' | 'customer';
export type NteInventoryEnumInventoryStatus =
    | 'AVAILABLE'
    | 'AVAILABLE ASSET'
    | 'ALLOCATED'
    | 'ONPROCESS'
    | 'ONDELIVERY'
    | 'ONDELIVERY REFURBISHED'
    | 'INTECHNICIAN'
    | 'INSTALLED'
    | 'READY TO DISMANTLE'
    | 'UNAVAILABLE'
    | 'available'
    | 'unavailable'
    | 'installed';
export type NteInventoryEnumConditionStatus =
    | 'NORMAL'
    | 'DAMAGE'
    | 'REFURBISH'
    | 'normal'
    | 'damage'
    | 'refurbish';
export type NteInventoryEnumTypeTransaksi =
    | 'stock_transfer'
    | 'send_to_technician'
    | 'installation'
    | 'return_from_technician'
    | string;

export interface NteInventoryMasItemNte {
    id: NteInt8;
    type: string;
    merek: string;
    type_sn: string;
    item_description: string;
    is_active: boolean;
    scmt_product_id: number | null;
    scmt_product_code: string | null;
    created_at: NteTimestamp | null;
    updated_at: NteTimestamp | null;
}

export interface NteInventoryMasAddressNte {
    address_name: string;
    owner: NteInventoryEnumOwner;
    location_type: NteInventoryEnumLocationType;
    ui_label: string;
    is_active: boolean;
    created_at: NteTimestamp | null;
    mapping_mas_wh: number | null;
    check_sn: boolean;
    scmt_location_id: NteInt8 | null;
    scmt_location_code: string | null;
    parent_address: string | null;
    sync_enabled: boolean;
    last_synced_at: NteTimestamp | null;
}

export interface NteInventoryMasStatusNte {
    status_code: string;
    display_label: string;
    status_group:
        | 'available'
        | 'in_transit'
        | 'allocated'
        | 'technician'
        | 'unavailable'
        | 'installed';
    is_stock_available: boolean;
    sort_order: number;
    description: string | null;
    created_at: NteTimestamp;
}

export interface NteInventoryMasOwnerNte {
    owner_code: string;
    display_label: string;
    is_active: boolean;
    created_at: NteTimestamp;
}

export interface NteInventoryMasSnNte {
    id: NteInt8;
    serial_number: string;
    item_description: string;
    owner: NteInventoryOwnerCode;
    address: string | null;
    last_warehouse_address: string | null;
    inventory_status: NteInventoryEnumInventoryStatus;
    condition_status: NteInventoryEnumConditionStatus;
    wo_number: string | null;
    inet_number: string | null;
    item_id: NteInt8;
    location_type: 'WAREHOUSE' | 'TECHNICIAN' | 'CUSTOMER';
    location_code: string | null;
    location_description: string | null;
    scmt_item_id: NteInt8 | null;
    mac_address: string | null;
    status_sap: string | null;
    asset_number: string | null;
    sap_id: NteInt8 | null;
    purchase_reference: string | null;
    supplier: string | null;
    received_at: NteTimestamp | null;
    warranty_start_at: NteTimestamp | null;
    warranty_expired_at: NteTimestamp | null;
    holder_type: 'WAREHOUSE' | 'TECHNICIAN' | 'CUSTOMER' | null;
    holder_code: string | null;
    holder_name: string | null;
    last_trx_id: string | null;
    last_trx_type: string | null;
    last_trx_status: string | null;
    last_trx_at: NteTimestamp | null;
    source_system: string;
    first_seen_at: NteTimestamp;
    last_synced_at: NteTimestamp;
    created_at: NteTimestamp | null;
    updated_at: NteTimestamp | null;
}

export interface NteInventoryLogTransactionHeader {
    id_transaksi: string;
    type_transaksi: string;
    asal: string | null;
    tujuan: string | null;
    status: string;
    created_by: string;
    created_at: NteTimestamp;
    updated_at: NteTimestamp;
    notes: string | null;
    source_system: string;
    asal_type: 'WAREHOUSE' | 'TECHNICIAN' | 'CUSTOMER' | null;
    asal_code: string | null;
    asal_name: string | null;
    tujuan_type: 'WAREHOUSE' | 'TECHNICIAN' | 'CUSTOMER' | null;
    tujuan_code: string | null;
    tujuan_name: string | null;
    scan_status: string | null;
    approved_by: string | null;
    approved_at: NteTimestamp | null;
    raw_created_at: NteTimestamp | null;
}

export interface NteInventoryLogTransactionItems {
    id: NteInt8;
    id_transaksi: string;
    serial_number: string;
    item_description: string | null;
    created_at: NteTimestamp;
    sn_id: NteInt8;
    item_id: NteInt8;
    trx_created_at: NteTimestamp;
    condition_status: string | null;
    asset_status: string | null;
    scmt_log_index: number | null;
}

export interface NteInventorySyncCheckpoints {
    id: number;
    address_name: string;
    scmt_location_id: NteInt8 | null;
    total_sn: number;
    inserted_sn: number;
    updated_sn: number;
    new_log_headers: number;
    new_log_items: number;
    status: string;
    error_message: string | null;
    last_synced_at: NteTimestamp | null;
    created_at: NteTimestamp;
}

export interface NteInventoryLogTransactionNte {
    id: NteInt8;
    id_transaksi: string;
    serial_number: string;
    type_transaksi: NteInventoryEnumTypeTransaksi;
    asal: string | null;
    tujuan: string | null;
    create_at: NteTimestamp | null;
    create_by: string | null;
}

// Module augmentation — adds nte_inventory tables to the generated DB interface
declare module '@/lib/db/database.types' {
    interface DB {
        'nte_inventory.mas_item_nte': NteInventoryMasItemNte;
        'nte_inventory.mas_address_nte': NteInventoryMasAddressNte;
        'nte_inventory.mas_status_nte': NteInventoryMasStatusNte;
        'nte_inventory.mas_owner_nte': NteInventoryMasOwnerNte;
        'nte_inventory.mas_sn_nte': NteInventoryMasSnNte;
        'nte_inventory.log_transaction_header': NteInventoryLogTransactionHeader;
        'nte_inventory.log_transaction_items': NteInventoryLogTransactionItems;
        'nte_inventory.sync_checkpoints': NteInventorySyncCheckpoints;
        'nte_inventory.log_transaction_nte': NteInventoryLogTransactionNte;
    }
}
