import type { NteScopeBucket, NteStatusGroup, NteTabKey } from './nte-stock-presentation';

export interface NteTabStats {
    totalInWarehouse: number;
    readyStock: number;
    availableReguler: number;
    availableAsset: number;
    inTransit: number;
    allocatedProcess: number;
    unavailable: number;
}

export interface NteScopeSummaryCounts {
    warehouse: number;
    technician: number;
    installed: number;
    all: number;
    externalWarehouse: number;
}

export interface NteKpiSummary {
    totalScope: number;
    ready: number;
    availableReguler: number;
    availableAsset: number;
    inTransit: number;
    allocatedProcess: number;
    technician: number;
    installed: number;
    unavailable: number;
}

export interface NteStatusOption {
    statusCode: string;
    displayLabel: string;
    statusGroup: NteStatusGroup;
    isStockAvailable: boolean;
    count: number;
}

export interface NteWarehouseCategoryBreakdown {
    type: string;
    ready: number;
    nonReady: number;
    total: number;
}

export interface NteWarehouseMatrixRow {
    addressName: string;
    uiLabel: string;
    soName: string;
    owner: NteTabKey;
    scmtLocationCode: string | null;
    lastSyncedAt: string | null;
    syncStatus: string | null;
    ready: number;
    availableReguler: number;
    availableAsset: number;
    inTransit: number;
    allocatedProcess: number;
    technician: number;
    installed: number;
    unavailable: number;
    total: number;
    availableCategories: Record<string, number>;
    assetCategories: Record<string, number>;
    categories: Record<string, NteWarehouseCategoryBreakdown>;
}

export interface NteTopModelItem {
    type: string;
    merek: string;
    typeSn: string;
    ready: number;
    nonReady: number;
    total: number;
}

export interface NteSyncCheckpointItem {
    addressName: string;
    uiLabel: string;
    soName: string;
    owner: NteTabKey;
    totalSn: number;
    status: string;
    lastSyncedAt: string | null;
}

export interface NteStockOverviewData {
    tab: NteTabKey;
    scope: NteScopeBucket;
    tabStats: Record<NteTabKey, NteTabStats>;
    scopeCounts: NteScopeSummaryCounts;
    kpis: NteKpiSummary;
    categories: string[];
    warehouseMatrix: NteWarehouseMatrixRow[];
    topModels: NteTopModelItem[];
    statusOptions: NteStatusOption[];
    typeOptions: string[];
    merekOptions: string[];
    ownerOptions: Array<{ code: string; label: string }>;
    syncSummary: {
        totalEnabled: number;
        okCount: number;
        lastSyncedAt: string | null;
        checkpoints: NteSyncCheckpointItem[];
    };
}

export interface NteStockFilterParams {
    tab: NteTabKey;
    scope: NteScopeBucket;
    warehouse?: string;
    statusGroup?: string;
    statusCode?: string;
    itemType?: string;
    merek?: string;
    owner?: string;
    search?: string;
    page: number;
    pageSize: number;
}

export interface NteModelSummaryRow {
    addressName: string;
    warehouseLabel: string;
    soName: string;
    itemType: string;
    merek: string;
    typeSn: string;
    itemDescription: string;
    snOwner: string;
    availableReguler: number;
    availableAsset: number;
    ready: number;
    inTransit: number;
    allocatedProcess: number;
    technician: number;
    installed: number;
    unavailable: number;
    total: number;
}

export interface NteSerialRow {
    id: string;
    serialNumber: string;
    macAddress: string | null;
    itemDescription: string;
    itemType: string;
    merek: string;
    typeSn: string;
    snOwner: string;
    inventoryStatus: string;
    conditionStatus: string;
    address: string | null;
    warehouseLabel: string;
    lastWarehouseAddress: string | null;
    lastWarehouseLabel: string;
    locationType: string;
    locationDescription: string | null;
    holderType: string | null;
    holderCode: string | null;
    holderName: string | null;
    statusSap: string | null;
    assetNumber: string | null;
    warrantyExpiredAt: string | null;
    woNumber: string | null;
    inetNumber: string | null;
    lastTrxId: string | null;
    lastTrxType: string | null;
    lastTrxAt: string | null;
    lastSyncedAt: string | null;
}

export interface NteTimelineEntry {
    id: string;
    idTransaksi: string;
    typeTransaksi: string;
    status: string;
    sourceSystem: string;
    asal: string | null;
    asalLabel: string | null;
    asalCode: string | null;
    tujuan: string | null;
    tujuanLabel: string | null;
    tujuanCode: string | null;
    conditionStatus: string | null;
    assetStatus: string | null;
    createdBy: string;
    createdByName: string | null;
    approvedBy: string | null;
    approvedAt: string | null;
    trxAt: string;
    notes: string | null;
}

export interface NteSerialDetail extends NteSerialRow {
    scmtItemId: string | null;
    locationCode: string | null;
    sapId: string | null;
    purchaseReference: string | null;
    supplier: string | null;
    receivedAt: string | null;
    warrantyStartAt: string | null;
    lastTrxStatus: string | null;
    sourceSystem: string;
    firstSeenAt: string | null;
    timeline: NteTimelineEntry[];
}

export interface PaginatedResult<T> {
    rows: T[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
}
