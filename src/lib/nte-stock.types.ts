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

export type NteScmtAuthStatus = 'ACTIVE' | 'AUTH_EXPIRED' | 'UNCONFIGURED';
export type NteScmtSyncRunStatus = 'IDLE' | 'RUNNING' | 'SUCCESS' | 'FAILED' | 'AUTH_EXPIRED';

export interface NteSyncCheckpointItem {
    addressName: string;
    uiLabel: string;
    soName: string;
    owner: NteTabKey;
    scmtLocationId: string | null;
    totalSn: number;
    insertedSn: number;
    updatedSn: number;
    newLogHeaders: number;
    newLogItems: number;
    status: string;
    errorMessage: string | null;
    lastSyncedAt: string | null;
    lastAttemptAt: string | null;
}

export interface NteScmtRunHistoryItem {
    batchId: string;
    sourceAction: 'system' | 'manual';
    syncMode: 'incremental' | 'full_enrich';
    triggeredBy: string;
    warehouseCount: number;
    snCount: number;
    status: 'PENDING' | 'PROCESSED' | 'FAILED';
    insertedSn: number | null;
    updatedSn: number | null;
    touchedSn: number | null;
    newLogItems: number | null;
    errorMessage: string | null;
    createdAt: string;
    processedAt: string | null;
}

export interface NteScmtSyncControl {
    /** Token & sync action permission (SuperUser + Pejabat with policy:manage). */
    canManage: boolean;
    /** SuperUser-only visibility flag for Disconnected banner & technical error details. */
    isSuperUser: boolean;
    /** Exposed only to SuperUser; null for non-SuperUser so staff/teknisi never see Disconnected alert. */
    authStatus: NteScmtAuthStatus | null;
    lastSyncStatus: NteScmtSyncRunStatus | null;
    lastSyncMode: string | null;
    lastSyncedAt: string | null;
    lastAttemptAt: string | null;
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    tokenUpdatedAt: string | null;
    tokenUpdatedBy: string | null;
    tokenIat: string | null;
    tokenExp?: string | null;
    tokenOwnerLabel: string | null;
    recentRuns: NteScmtRunHistoryItem[];
}

export type ScmtSyncJobStatus =
    | { status: 'queued'; message?: string }
    | { status: 'running'; message?: string }
    | {
          status: 'success';
          message?: string;
          data?: {
              mode: 'incremental' | 'full_enrich';
              insertedSn: number;
              updatedSn: number;
              touchedSn: number;
              newLogItems: number;
              warehouses: number;
          };
      }
    | { status: 'error'; error?: string; authExpired?: boolean }
    | { status: 'not_found' };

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
        syncControl: NteScmtSyncControl;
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
