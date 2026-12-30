'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
    AlertTriangle,
    Check,
    Copy,
    Eye,
    FilterX,
    KeyRound,
    Layers,
    ListFilter,
    Loader2,
    RefreshCw,
    Server,
} from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
    checkScmtSyncJobStatusAction,
    triggerScmtSyncAction,
} from '@/app/(DashboardLayout)/_actions/nte-scmt-sync-actions';
import {
    getNteStockModelsAction,
    getNteStockOverviewAction,
    getNteStockSerialsAction,
} from '@/app/(DashboardLayout)/_actions/nte-stock-actions';
import { DataTable } from '@/app/components/shared/DataTable';
import { DataTablePagination } from '@/app/components/shared/DataTablePagination';
import { usePageFilterEsc } from '@/app/components/shared/usePageFilterEsc';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { SearchField } from '@/components/ui/search-field';
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { formatDateId } from '@/lib/formatters';
import type {
    NteModelSummaryRow,
    NteSerialRow,
    NteStockFilterParams,
    NteStockOverviewData,
    PaginatedResult,
    ScmtSyncJobStatus,
} from '@/lib/nte-stock.types';
import type { NteScopeBucket, NteTabKey, NteViewMode } from '@/lib/nte-stock-presentation';
import { queryKeys } from '@/lib/query-keys';
import { createColumnHelper, getCoreRowModel, useReactTable } from '@/lib/table';
import { cn } from '@/lib/utils';
import { NteKpiStrip } from './NteKpiStrip';
import { NteScmtTokenDialog } from './NteScmtTokenDialog';
import { NteSnDetailSheet } from './NteSnDetailSheet';
import {
    NteConditionBadge,
    NteOwnerBadge,
    NteStatusBadge,
    NteWarrantyBadge,
} from './NteStatusBadge';
import { NteSyncStatusSheet } from './NteSyncStatusSheet';
import { NteWarehouseMatrix } from './NteWarehouseMatrix';

interface StockNteDashboardClientProps {
    initialTab: NteTabKey;
    initialScope: NteScopeBucket;
    initialView: NteViewMode;
    initialOverview: NteStockOverviewData;
    initialModels: PaginatedResult<NteModelSummaryRow>;
    initialSerials: PaginatedResult<NteSerialRow>;
}

const modelColumnHelper = createColumnHelper<NteModelSummaryRow>();
const serialColumnHelper = createColumnHelper<NteSerialRow>();

const SCOPE_OPTIONS: Array<{ key: NteScopeBucket; label: string }> = [
    { key: 'warehouse', label: 'Di Gudang Aktif' },
    { key: 'technician', label: 'Di Teknisi' },
    { key: 'installed', label: 'Terpasang' },
    { key: 'all', label: 'Semua SN' },
];

export function StockNteDashboardClient({
    initialTab,
    initialScope,
    initialView,
    initialOverview,
    initialModels,
    initialSerials,
}: StockNteDashboardClientProps) {
    const queryClient = useQueryClient();
    const urlSearchParams = useSearchParams();

    const [tab, setTab] = useState<NteTabKey>(initialTab);
    const [scope, setScope] = useState<NteScopeBucket>(initialScope);
    const [viewMode, setViewMode] = useState<NteViewMode>(initialView);
    const [warehouse, setWarehouse] = useState<string>('all');
    const [statusGroup, setStatusGroup] = useState<string>('all');
    const [statusCode, setStatusCode] = useState<string>('all');
    const [itemType, setItemType] = useState<string>('all');
    const [merek, setMerek] = useState<string>('all');
    const [owner, setOwner] = useState<string>('all');
    const [searchInput, setSearchInput] = useState<string>('');
    const [debouncedSearch, setDebouncedSearch] = useState<string>('');
    const [page, setPage] = useState<number>(1);
    const [pageSize, setPageSize] = useState<number>(20);
    const [showMatrix, setShowMatrix] = useState<boolean>(true);
    const [selectedSn, setSelectedSn] = useState<string | null>(null);
    const [sheetOpen, setSheetOpen] = useState<boolean>(false);
    const [copiedSn, setCopiedSn] = useState<string | null>(null);
    const [syncStatusSheetOpen, setSyncStatusSheetOpen] = useState<boolean>(false);
    const [tokenDialogOpen, setTokenDialogOpen] = useState<boolean>(false);
    const [activeJobId, setActiveJobId] = useState<string | null>(null);
    const [activeJobStatus, setActiveJobStatus] = useState<ScmtSyncJobStatus | null>(null);
    const [isTriggeringSync, setIsTriggeringSync] = useState<boolean>(false);

    // Sync tab if navigated via TopCards links (/stock-nte?tab=tif or ?tab=telkom)
    const urlTabParam = urlSearchParams.get('tab');
    useEffect(() => {
        if (urlTabParam === 'tif' || urlTabParam === 'telkom') {
            setTab((prev) => {
                if (prev === urlTabParam) return prev;
                setWarehouse('all');
                setStatusGroup('all');
                setStatusCode('all');
                setItemType('all');
                setMerek('all');
                setOwner('all');
                setPage(1);
                return urlTabParam;
            });
        }
    }, [urlTabParam]);

    // Debounce search query cleanly
    useEffect(() => {
        const timer = setTimeout(() => {
            const trimmed = searchInput.trim();
            setDebouncedSearch((prev) => {
                if (prev !== trimmed) {
                    setPage(1);
                }
                return trimmed;
            });
        }, 300);
        return () => clearTimeout(timer);
    }, [searchInput]);

    // Sync browser URL query softly without server re-navigation
    useEffect(() => {
        if (typeof window === 'undefined') return;
        const params = new URLSearchParams(window.location.search);
        params.set('tab', tab);
        if (scope === 'warehouse') params.delete('scope');
        else params.set('scope', scope);
        if (viewMode === 'summary') params.delete('view');
        else params.set('view', viewMode);

        const nextSearch = params.toString();
        const target = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`;
        if (`${window.location.pathname}${window.location.search}` !== target) {
            window.history.replaceState(null, '', target);
        }
    }, [tab, scope, viewMode]);

    const hasActiveFilters = Boolean(
        warehouse !== 'all' ||
            statusGroup !== 'all' ||
            statusCode !== 'all' ||
            itemType !== 'all' ||
            merek !== 'all' ||
            owner !== 'all' ||
            searchInput.trim()
    );

    const handleResetFilters = useCallback(() => {
        setWarehouse('all');
        setStatusGroup('all');
        setStatusCode('all');
        setItemType('all');
        setMerek('all');
        setOwner('all');
        setSearchInput('');
        setDebouncedSearch('');
        setPage(1);
    }, []);

    usePageFilterEsc({
        isActive: hasActiveFilters,
        onReset: handleResetFilters,
    });

    const filterPayload: NteStockFilterParams = useMemo(
        () => ({
            tab,
            scope,
            warehouse: warehouse === 'all' ? undefined : warehouse,
            statusGroup: statusGroup === 'all' ? undefined : statusGroup,
            statusCode: statusCode === 'all' ? undefined : statusCode,
            itemType: itemType === 'all' ? undefined : itemType,
            merek: merek === 'all' ? undefined : merek,
            owner: owner === 'all' ? undefined : owner,
            search: debouncedSearch || undefined,
            page,
            pageSize,
        }),
        [
            tab,
            scope,
            warehouse,
            statusGroup,
            statusCode,
            itemType,
            merek,
            owner,
            debouncedSearch,
            page,
            pageSize,
        ]
    );

    const isInitialOverview = tab === initialTab && scope === initialScope;
    const isInitialFilterState =
        isInitialOverview && !hasActiveFilters && page === 1 && pageSize === 20;

    const overviewQuery = useQuery({
        queryKey: queryKeys.nteStock.overview(tab, scope),
        queryFn: async () => {
            const res = await getNteStockOverviewAction({ tab, scope });
            if (!res.success) throw new Error(res.error);
            return res.data;
        },
        initialData: isInitialOverview ? initialOverview : undefined,
        staleTime: 30_000,
        refetchOnWindowFocus: false,
    });

    const modelsQuery = useQuery({
        queryKey: queryKeys.nteStock.models(filterPayload as unknown as Record<string, unknown>),
        queryFn: async () => {
            const res = await getNteStockModelsAction(filterPayload);
            if (!res.success) throw new Error(res.error);
            return res.data;
        },
        initialData: isInitialFilterState && viewMode === 'summary' ? initialModels : undefined,
        enabled: viewMode === 'summary',
        staleTime: 30_000,
        refetchOnWindowFocus: false,
    });

    const serialsQuery = useQuery({
        queryKey: queryKeys.nteStock.serials(filterPayload as unknown as Record<string, unknown>),
        queryFn: async () => {
            const res = await getNteStockSerialsAction(filterPayload);
            if (!res.success) throw new Error(res.error);
            return res.data;
        },
        initialData: isInitialFilterState && viewMode === 'serials' ? initialSerials : undefined,
        enabled: viewMode === 'serials',
        staleTime: 30_000,
        refetchOnWindowFocus: false,
    });

    const overview = overviewQuery.data ?? initialOverview;

    const handleTabChange = (nextTab: string) => {
        if (nextTab !== 'tif' && nextTab !== 'telkom') return;
        setTab(nextTab);
        handleResetFilters();
    };

    const handleScopeChange = (nextScope: NteScopeBucket) => {
        setScope(nextScope);
        setWarehouse('all');
        setStatusGroup('all');
        setStatusCode('all');
        setPage(1);
    };

    const handleMatrixFilter = useCallback(
        (patch: {
            warehouse?: string;
            itemType?: string;
            statusGroup?: string;
            statusCode?: string;
            merek?: string;
            search?: string;
            scope?: NteScopeBucket;
        }) => {
            if (patch.scope !== undefined) setScope(patch.scope);
            if (patch.warehouse !== undefined) setWarehouse(patch.warehouse);
            if (patch.itemType !== undefined) setItemType(patch.itemType);
            if (patch.statusGroup !== undefined) {
                setStatusGroup(patch.statusGroup);
                if (patch.statusCode === undefined) {
                    setStatusCode('all');
                }
            }
            if (patch.statusCode !== undefined) {
                setStatusCode(patch.statusCode);
                if (patch.statusCode !== 'all') {
                    setStatusGroup('all');
                }
            }
            if (patch.merek !== undefined) setMerek(patch.merek);
            if (patch.search !== undefined) {
                setSearchInput(patch.search);
                setDebouncedSearch(patch.search);
            }
            setPage(1);
        },
        []
    );

    const handleDrillDownModel = useCallback((row: NteModelSummaryRow) => {
        setWarehouse(row.addressName);
        setItemType(row.itemType);
        setMerek(row.merek);
        setOwner(row.snOwner);
        setSearchInput(row.typeSn);
        setDebouncedSearch(row.typeSn);
        setPage(1);
        setViewMode('serials');
    }, []);

    const handleOpenSerialDetail = useCallback((serialNumber: string) => {
        setSelectedSn(serialNumber);
        setSheetOpen(true);
    }, []);

    const handleCopySn = useCallback(async (sn: string) => {
        try {
            await navigator.clipboard.writeText(sn);
            setCopiedSn(sn);
            toast.success(`SN ${sn} disalin.`);
            setTimeout(() => setCopiedSn(null), 1500);
        } catch {
            toast.error('Gagal menyalin serial number.');
        }
    }, []);

    const handleRefreshAll = async () => {
        await queryClient.invalidateQueries({ queryKey: queryKeys.nteStock.all });
        toast.success('Data stok NTE diperbarui.');
    };

    const modelColumns = useMemo(
        () => [
            modelColumnHelper.accessor('warehouseLabel', {
                header: 'Gudang',
                size: 170,
                cell: (info) => (
                    <div className="flex flex-col">
                        <span className="font-semibold text-foreground">{info.getValue()}</span>
                        <span className="text-xs text-muted-foreground">
                            SO {info.row.original.soName}
                        </span>
                    </div>
                ),
            }),
            modelColumnHelper.accessor('itemType', {
                header: 'Kategori',
                size: 130,
                cell: (info) => (
                    <Badge variant="outline" className="text-[11px] font-medium">
                        {info.getValue()}
                    </Badge>
                ),
            }),
            modelColumnHelper.accessor('typeSn', {
                header: 'Merek & Tipe Model',
                size: 220,
                cell: (info) => (
                    <div className="flex flex-col">
                        <span className="font-semibold text-foreground">{info.getValue()}</span>
                        <span className="text-xs text-muted-foreground">
                            {info.row.original.merek}
                        </span>
                    </div>
                ),
            }),
            modelColumnHelper.accessor('snOwner', {
                header: () => <div className="text-center">Owner</div>,
                size: 110,
                cell: (info) => (
                    <div className="flex justify-center">
                        <NteOwnerBadge owner={info.getValue()} />
                    </div>
                ),
            }),
            modelColumnHelper.accessor('availableReguler', {
                header: () => <div className="text-right">Available</div>,
                size: 90,
                cell: (info) => (
                    <div className="text-right font-semibold tabular-nums text-success">
                        {info.getValue().toLocaleString('id-ID')}
                    </div>
                ),
            }),
            modelColumnHelper.accessor('availableAsset', {
                header: () => <div className="text-right">Asset</div>,
                size: 80,
                cell: (info) => {
                    const val = info.getValue();
                    return (
                        <div
                            className={cn(
                                'text-right font-semibold tabular-nums',
                                val > 0
                                    ? 'text-primary dark:text-blue-400'
                                    : 'text-muted-foreground'
                            )}
                        >
                            {val.toLocaleString('id-ID')}
                        </div>
                    );
                },
            }),
            modelColumnHelper.accessor('inTransit', {
                header: () => <div className="text-right">Transit</div>,
                size: 80,
                cell: (info) => {
                    const val = info.getValue();
                    return (
                        <div
                            className={cn(
                                'text-right font-semibold tabular-nums',
                                val > 0 ? 'text-info' : 'text-muted-foreground'
                            )}
                        >
                            {val.toLocaleString('id-ID')}
                        </div>
                    );
                },
            }),
            modelColumnHelper.accessor('allocatedProcess', {
                header: () => <div className="text-right">Alokasi</div>,
                size: 80,
                cell: (info) => {
                    const val = info.getValue();
                    return (
                        <div
                            className={cn(
                                'text-right font-semibold tabular-nums',
                                val > 0 ? 'text-warning' : 'text-muted-foreground'
                            )}
                        >
                            {val.toLocaleString('id-ID')}
                        </div>
                    );
                },
            }),
            modelColumnHelper.accessor('unavailable', {
                header: () => <div className="text-right">Unavail.</div>,
                size: 85,
                cell: (info) => {
                    const val = info.getValue();
                    return (
                        <div
                            className={cn(
                                'text-right font-semibold tabular-nums',
                                val > 0 ? 'text-destructive' : 'text-muted-foreground'
                            )}
                        >
                            {val.toLocaleString('id-ID')}
                        </div>
                    );
                },
            }),
            modelColumnHelper.accessor('total', {
                header: () => <div className="text-right">Total</div>,
                size: 80,
                cell: (info) => (
                    <div className="text-right font-bold tabular-nums text-foreground">
                        {info.getValue().toLocaleString('id-ID')}
                    </div>
                ),
            }),
            modelColumnHelper.display({
                id: 'actions',
                header: () => <div className="text-right">Aksi</div>,
                size: 100,
                cell: (info) => (
                    <div className="flex justify-end">
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => handleDrillDownModel(info.row.original)}
                            className="h-7 px-2.5 text-xs gap-1"
                        >
                            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                            Lihat SN
                        </Button>
                    </div>
                ),
            }),
        ],
        [handleDrillDownModel]
    );

    const serialColumns = useMemo(
        () => [
            serialColumnHelper.accessor('serialNumber', {
                header: 'Serial Number & MAC',
                size: 210,
                cell: (info) => {
                    const row = info.row.original;
                    const sn = info.getValue();
                    return (
                        <div className="flex items-start gap-1.5">
                            <div className="flex flex-col min-w-0">
                                <button
                                    type="button"
                                    onClick={() => handleOpenSerialDetail(sn)}
                                    className="font-mono text-xs sm:text-sm font-semibold text-primary hover:underline text-left cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary rounded"
                                >
                                    {sn}
                                </button>
                                <span className="font-mono text-[11px] text-muted-foreground">
                                    {row.macAddress ? `MAC: ${row.macAddress}` : 'MAC: —'}
                                </span>
                            </div>
                            <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                aria-label={`Salin SN ${sn}`}
                                title="Salin SN"
                                onClick={() => handleCopySn(sn)}
                                className="h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
                            >
                                {copiedSn === sn ? (
                                    <Check className="h-3 w-3 text-success" />
                                ) : (
                                    <Copy className="h-3 w-3" />
                                )}
                            </Button>
                        </div>
                    );
                },
            }),
            serialColumnHelper.accessor('typeSn', {
                header: 'Perangkat & Kondisi',
                size: 210,
                cell: (info) => {
                    const row = info.row.original;
                    return (
                        <div className="flex flex-col gap-0.5">
                            <div className="flex items-center gap-1.5">
                                <span className="font-semibold text-foreground">
                                    {row.merek} {info.getValue()}
                                </span>
                            </div>
                            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                                <span>{row.itemType}</span>
                                <span>•</span>
                                <NteConditionBadge condition={row.conditionStatus} />
                            </div>
                        </div>
                    );
                },
            }),
            serialColumnHelper.accessor('snOwner', {
                header: () => <div className="text-center">Owner</div>,
                size: 105,
                cell: (info) => (
                    <div className="flex justify-center">
                        <NteOwnerBadge owner={info.getValue()} />
                    </div>
                ),
            }),
            serialColumnHelper.accessor('inventoryStatus', {
                header: () => <div className="text-center">Status SCMT</div>,
                size: 150,
                cell: (info) => (
                    <div className="flex justify-center">
                        <NteStatusBadge status={info.getValue()} />
                    </div>
                ),
            }),
            serialColumnHelper.accessor('warehouseLabel', {
                header: 'Lokasi / Pemegang',
                size: 220,
                cell: (info) => {
                    const row = info.row.original;
                    const primaryLoc =
                        row.address === null ? row.locationDescription || '—' : info.getValue();
                    return (
                        <div className="flex flex-col max-w-60">
                            <span
                                className="font-medium text-foreground truncate"
                                title={primaryLoc}
                            >
                                {primaryLoc}
                            </span>
                            <span className="text-[11px] text-muted-foreground truncate">
                                {row.holderName
                                    ? `${row.holderName}${row.holderCode ? ` (${row.holderCode})` : ''}`
                                    : row.woNumber
                                      ? `WO: ${row.woNumber}`
                                      : `Asal: ${row.lastWarehouseLabel}`}
                            </span>
                        </div>
                    );
                },
            }),
            serialColumnHelper.accessor('warrantyExpiredAt', {
                header: 'SAP & Garansi',
                size: 165,
                cell: (info) => {
                    const row = info.row.original;
                    return (
                        <div className="flex flex-col gap-0.5">
                            <NteWarrantyBadge expiredAt={info.getValue()} />
                            {(row.assetNumber || row.statusSap) && (
                                <span className="font-mono text-[11px] text-muted-foreground truncate max-w-44">
                                    {row.assetNumber || row.statusSap}
                                </span>
                            )}
                        </div>
                    );
                },
            }),
            serialColumnHelper.display({
                id: 'actions',
                header: () => <div className="text-right">Aksi</div>,
                size: 90,
                cell: (info) => (
                    <div className="flex justify-end">
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => handleOpenSerialDetail(info.row.original.serialNumber)}
                            className="h-7 px-2.5 text-xs gap-1"
                        >
                            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                            Detail
                        </Button>
                    </div>
                ),
            }),
        ],
        [copiedSn, handleCopySn, handleOpenSerialDetail]
    );

    const activeModelsData = modelsQuery.data ?? initialModels;
    const activeSerialsData = serialsQuery.data ?? initialSerials;

    const paginationState = useMemo(
        () => ({
            pageIndex: page - 1,
            pageSize,
        }),
        [page, pageSize]
    );

    const modelTable = useReactTable({
        data: activeModelsData.rows,
        columns: modelColumns,
        getCoreRowModel: getCoreRowModel(),
        manualPagination: true,
        pageCount: activeModelsData.totalPages,
        state: { pagination: paginationState },
        onPaginationChange: (updater) => {
            const next = typeof updater === 'function' ? updater(paginationState) : updater;
            setPage(next.pageIndex + 1);
            setPageSize(next.pageSize);
        },
    });

    const serialTable = useReactTable({
        data: activeSerialsData.rows,
        columns: serialColumns,
        getCoreRowModel: getCoreRowModel(),
        manualPagination: true,
        pageCount: activeSerialsData.totalPages,
        state: { pagination: paginationState },
        onPaginationChange: (updater) => {
            const next = typeof updater === 'function' ? updater(paginationState) : updater;
            setPage(next.pageIndex + 1);
            setPageSize(next.pageSize);
        },
    });

    const isFetchingAny =
        overviewQuery.isFetching ||
        (viewMode === 'summary' ? modelsQuery.isFetching : serialsQuery.isFetching);

    const tifStats = overview.tabStats.tif;
    const telkomStats = overview.tabStats.telkom;
    const { syncControl } = overview.syncSummary;
    const isDisconnectedForSuperUser =
        syncControl.isSuperUser &&
        (syncControl.authStatus === 'AUTH_EXPIRED' || syncControl.authStatus === 'UNCONFIGURED');
    const isAllCheckpointsOk =
        overview.syncSummary.okCount === overview.syncSummary.totalEnabled &&
        overview.syncSummary.totalEnabled > 0;
    const isJobBusy =
        Boolean(activeJobId) &&
        (activeJobStatus?.status === 'queued' || activeJobStatus?.status === 'running');

    useEffect(() => {
        if (!activeJobId) return;
        let cancelled = false;
        let timerId: ReturnType<typeof setTimeout> | null = null;

        const poll = async () => {
            try {
                const status = await checkScmtSyncJobStatusAction(activeJobId);
                if (cancelled) return;
                setActiveJobStatus(status);

                if (status.status === 'success') {
                    toast.success(status.message || 'Sinkronisasi SCMT NTE selesai.');
                    setActiveJobId(null);
                    setActiveJobStatus(null);
                    await Promise.all([
                        queryClient.invalidateQueries({ queryKey: queryKeys.nteStock.all }),
                        queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.all }),
                    ]);
                    return;
                }

                if (status.status === 'error') {
                    toast.error(status.error || 'Sinkronisasi SCMT NTE gagal.');
                    setActiveJobId(null);
                    setActiveJobStatus(null);
                    await queryClient.invalidateQueries({ queryKey: queryKeys.nteStock.all });
                    return;
                }

                if (status.status === 'not_found') {
                    setActiveJobId(null);
                    setActiveJobStatus(null);
                    return;
                }

                timerId = setTimeout(poll, 2000);
            } catch {
                if (!cancelled) {
                    timerId = setTimeout(poll, 3000);
                }
            }
        };

        void poll();
        return () => {
            cancelled = true;
            if (timerId) clearTimeout(timerId);
        };
    }, [activeJobId, queryClient]);

    const handleTriggerManualSync = useCallback(async (mode: 'incremental' | 'full_enrich') => {
        setIsTriggeringSync(true);
        try {
            const res = await triggerScmtSyncAction({ mode });
            if (!res.success) {
                toast.error(res.error);
                return;
            }
            setActiveJobStatus({
                status: 'queued',
                message: 'Memulai sinkronisasi SCMT...',
            });
            setActiveJobId(res.jobId);
            toast.info(
                `Sinkronisasi SCMT (${mode === 'full_enrich' ? 'Full Enrich' : 'Incremental'}) dijadwalkan.`
            );
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Gagal memicu sinkronisasi SCMT.');
        } finally {
            setIsTriggeringSync(false);
        }
    }, []);

    return (
        <div className="flex flex-col gap-4 w-full min-w-0 max-w-full">
            {/* Top Bar: Tabs TIF vs TELKOM + Sync Freshness */}
            <Card className="p-4 sm:p-5 gap-3">
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                    <div className="flex flex-col gap-2.5">
                        <div className="flex items-center gap-2.5">
                            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                                <Server className="h-4.5 w-4.5" aria-hidden="true" />
                            </div>
                            <div>
                                <h2 className="text-base sm:text-lg font-bold text-foreground">
                                    Monitoring Stok Perangkat NTE / ONT
                                </h2>
                                <p className="text-xs text-muted-foreground">
                                    Data inventaris SN terintegrasi SCMT (gudang fisik, teknisi, dan
                                    histori perangkat).
                                </p>
                            </div>
                        </div>

                        <Tabs value={tab} onValueChange={handleTabChange}>
                            <TabsList className="h-auto p-1 gap-1.5 flex-wrap justify-start">
                                <TabsTrigger
                                    value="tif"
                                    className="gap-2 px-3.5 py-2 text-xs sm:text-sm font-semibold"
                                >
                                    <span>TIF</span>
                                    <Badge
                                        variant={tab === 'tif' ? 'secondary' : 'gray'}
                                        className="px-2 py-0 text-[11px] font-bold tabular-nums"
                                    >
                                        {tifStats.totalInWarehouse.toLocaleString('id-ID')} unit (
                                        {tifStats.readyStock.toLocaleString('id-ID')} siap)
                                    </Badge>
                                </TabsTrigger>
                                <TabsTrigger
                                    value="telkom"
                                    className="gap-2 px-3.5 py-2 text-xs sm:text-sm font-semibold"
                                >
                                    <span>TELKOM</span>
                                    <Badge
                                        variant={tab === 'telkom' ? 'secondary' : 'gray'}
                                        className="px-2 py-0 text-[11px] font-bold tabular-nums"
                                    >
                                        {telkomStats.totalInWarehouse.toLocaleString('id-ID')} unit
                                        ({telkomStats.readyStock.toLocaleString('id-ID')} siap)
                                    </Badge>
                                </TabsTrigger>
                            </TabsList>
                        </Tabs>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 lg:self-start">
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => setSyncStatusSheetOpen(true)}
                            aria-label="Lihat detail status sinkronisasi SCMT"
                            className={cn(
                                'h-8 gap-1.5 text-xs font-normal',
                                isDisconnectedForSuperUser
                                    ? 'border-destructive/50 bg-destructive/10 text-destructive hover:bg-destructive/15 font-semibold'
                                    : 'border-border/80 bg-muted/30 text-muted-foreground hover:text-foreground'
                            )}
                        >
                            {isJobBusy ? (
                                <Loader2
                                    className="h-3.5 w-3.5 animate-spin text-primary"
                                    aria-hidden="true"
                                />
                            ) : (
                                <span
                                    className={cn(
                                        'h-2 w-2 rounded-full',
                                        isDisconnectedForSuperUser
                                            ? 'bg-destructive'
                                            : isAllCheckpointsOk
                                              ? 'bg-success'
                                              : syncControl.isSuperUser
                                                ? 'bg-warning'
                                                : 'bg-success'
                                    )}
                                    aria-hidden="true"
                                />
                            )}
                            {isDisconnectedForSuperUser ? (
                                <span>SCMT: Disconnected</span>
                            ) : isAllCheckpointsOk ? (
                                <span>
                                    Sync SCMT: {formatDateId(overview.syncSummary.lastSyncedAt)} (
                                    {overview.syncSummary.okCount}/
                                    {overview.syncSummary.totalEnabled})
                                </span>
                            ) : syncControl.isSuperUser ? (
                                <span>
                                    Sync SCMT: {formatDateId(overview.syncSummary.lastSyncedAt)} (
                                    {overview.syncSummary.okCount}/
                                    {overview.syncSummary.totalEnabled})
                                </span>
                            ) : (
                                <span>
                                    Sync SCMT: {formatDateId(overview.syncSummary.lastSyncedAt)}
                                </span>
                            )}
                        </Button>

                        {syncControl.canManage && (
                            <Button
                                type="button"
                                variant={isDisconnectedForSuperUser ? 'destructive' : 'outline'}
                                size="sm"
                                onClick={() => setTokenDialogOpen(true)}
                                disabled={isTriggeringSync || isJobBusy}
                                className="h-8 gap-1.5 text-xs"
                            >
                                <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                                Perbarui Token &amp; Sync SCMT
                            </Button>
                        )}

                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={handleRefreshAll}
                            disabled={isFetchingAny}
                            aria-label="Muat ulang data stok NTE"
                            className="h-8 gap-1.5 text-xs"
                        >
                            <RefreshCw
                                className={cn('h-3.5 w-3.5', isFetchingAny && 'animate-spin')}
                                aria-hidden="true"
                            />
                            Muat Ulang
                        </Button>
                    </div>
                </div>

                {isDisconnectedForSuperUser && (
                    <Alert
                        variant="lighterror"
                        className="border border-error/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-3"
                    >
                        <div className="flex items-start gap-2.5">
                            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                            <div>
                                <AlertTitle className="text-xs font-bold mb-0.5">
                                    SCMT API Disconnected
                                </AlertTitle>
                                <AlertDescription className="text-xs">
                                    {syncControl.authStatus === 'UNCONFIGURED'
                                        ? 'Tokenx SCMT belum dikonfigurasi pada sistem. Jadwal otomatis menunggu Tokenx aktif.'
                                        : 'Tokenx SCMT kedaluwarsa atau ditolak server SCMT (HTTP 401/403). Cron otomatis dijeda hingga token diperbarui.'}
                                    {overview.syncSummary.lastSyncedAt && (
                                        <span className="block text-[11px] opacity-90 mt-0.5">
                                            Data terakhir tersinkronisasi:{' '}
                                            {formatDateId(overview.syncSummary.lastSyncedAt)}
                                        </span>
                                    )}
                                </AlertDescription>
                            </div>
                        </div>
                        <Button
                            type="button"
                            size="sm"
                            variant="destructive"
                            onClick={() => setTokenDialogOpen(true)}
                            disabled={isTriggeringSync || isJobBusy}
                            className="h-8 text-xs gap-1.5 shrink-0"
                        >
                            <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                            Perbarui Token &amp; Sync SCMT
                        </Button>
                    </Alert>
                )}

                {/* Scope Bucket Filter Pills */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-border/60">
                    <fieldset
                        className="flex flex-wrap items-center gap-1.5 border-0 p-0 m-0"
                        aria-label="Cakupan lokasi perangkat"
                    >
                        <legend className="sr-only">Cakupan lokasi perangkat</legend>
                        {SCOPE_OPTIONS.map((opt) => {
                            const count =
                                opt.key === 'warehouse'
                                    ? overview.scopeCounts.warehouse
                                    : opt.key === 'technician'
                                      ? overview.scopeCounts.technician
                                      : opt.key === 'installed'
                                        ? overview.scopeCounts.installed
                                        : overview.scopeCounts.all;
                            const active = scope === opt.key;
                            return (
                                <Button
                                    key={opt.key}
                                    type="button"
                                    size="sm"
                                    variant={active ? 'default' : 'outline'}
                                    onClick={() => handleScopeChange(opt.key)}
                                    className="h-8 text-xs gap-1.5 rounded-lg"
                                >
                                    <span>{opt.label}</span>
                                    <span
                                        className={cn(
                                            'rounded-full px-1.5 py-0 text-[11px] font-bold tabular-nums',
                                            active
                                                ? 'bg-primary-foreground/20 text-primary-foreground'
                                                : 'bg-muted text-muted-foreground'
                                        )}
                                    >
                                        {count.toLocaleString('id-ID')}
                                    </span>
                                </Button>
                            );
                        })}
                    </fieldset>

                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setShowMatrix((prev) => !prev)}
                        className="h-8 text-xs gap-1.5 text-muted-foreground hover:text-foreground"
                    >
                        <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                        {showMatrix ? 'Sembunyikan Matriks SO' : 'Tampilkan Matriks SO'}
                    </Button>
                </div>
            </Card>

            {/* KPI Strip */}
            <NteKpiStrip
                kpis={overview.kpis}
                scope={scope}
                activeStatusGroup={statusGroup}
                onSelectStatusGroup={(group) => {
                    setStatusGroup(group);
                    setStatusCode('all');
                    setPage(1);
                }}
            />

            {/* Warehouse Matrix & Top Models */}
            {showMatrix && (
                <NteWarehouseMatrix
                    rows={overview.warehouseMatrix}
                    categories={overview.categories}
                    topModels={overview.topModels}
                    scope={scope}
                    selectedWarehouse={warehouse}
                    selectedItemType={itemType}
                    selectedStatusCode={statusCode}
                    onSelectFilter={handleMatrixFilter}
                />
            )}

            {/* Main Explorer Card */}
            <Card className="p-4 sm:p-5 gap-4 overflow-hidden">
                <CardHeader className="flex flex-col md:flex-row md:items-center justify-between gap-3 pb-3 border-b border-border/60">
                    <div>
                        <CardTitle className="text-base sm:text-lg font-bold">
                            {viewMode === 'summary'
                                ? 'Ringkasan Stok per Model & Gudang'
                                : 'Daftar Detail Serial Number'}
                        </CardTitle>
                        <CardDescription className="text-xs mt-0.5">
                            {viewMode === 'summary'
                                ? 'Klik “Lihat SN” pada baris model untuk memeriksa daftar nomor seri perangkatnya.'
                                : 'Klik nomor seri atau tombol Detail untuk membuka spesifikasi aset & histori log SCMT.'}
                        </CardDescription>
                    </div>

                    <div className="flex items-center gap-1.5 bg-muted/60 p-1 rounded-lg border border-border/60 self-start md:self-auto">
                        <Button
                            type="button"
                            size="sm"
                            variant={viewMode === 'summary' ? 'default' : 'ghost'}
                            onClick={() => {
                                setViewMode('summary');
                                setPage(1);
                            }}
                            className="h-7.5 px-3 text-xs gap-1.5"
                        >
                            <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                            Ringkasan Model
                        </Button>
                        <Button
                            type="button"
                            size="sm"
                            variant={viewMode === 'serials' ? 'default' : 'ghost'}
                            onClick={() => {
                                setViewMode('serials');
                                setPage(1);
                            }}
                            className="h-7.5 px-3 text-xs gap-1.5"
                        >
                            <ListFilter className="h-3.5 w-3.5" aria-hidden="true" />
                            Daftar Serial Number
                        </Button>
                    </div>
                </CardHeader>

                <CardContent className="p-0 flex flex-col gap-3.5">
                    {/* Filter Bar */}
                    <div className="flex flex-wrap items-center gap-2.5">
                        <SearchField
                            value={searchInput}
                            onValueChange={setSearchInput}
                            placeholder="Cari SN, MAC, Model, Teknisi, WO, Inet..."
                            wrapperClassName="w-full sm:w-64 lg:w-72"
                        />

                        <div className="w-full sm:w-44">
                            <Select
                                value={warehouse}
                                onValueChange={(val) => {
                                    setWarehouse(val);
                                    setPage(1);
                                }}
                            >
                                <SelectTrigger className="h-9 text-xs" aria-label="Pilih Gudang">
                                    <SelectValue placeholder="Semua Gudang" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">Semua Gudang</SelectItem>
                                    {overview.warehouseMatrix.map((wh) => (
                                        <SelectItem key={wh.addressName} value={wh.addressName}>
                                            {wh.uiLabel}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>

                        <div className="w-full sm:w-44">
                            <Select
                                value={statusCode}
                                onValueChange={(val) => {
                                    setStatusCode(val);
                                    if (val !== 'all') setStatusGroup('all');
                                    setPage(1);
                                }}
                            >
                                <SelectTrigger className="h-9 text-xs" aria-label="Pilih Status">
                                    <SelectValue placeholder="Semua Status" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">Semua Status</SelectItem>
                                    {overview.statusOptions.map((st) => (
                                        <SelectItem key={st.statusCode} value={st.statusCode}>
                                            {st.displayLabel} ({st.count.toLocaleString('id-ID')})
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>

                        <div className="w-full sm:w-36">
                            <Select
                                value={itemType}
                                onValueChange={(val) => {
                                    setItemType(val);
                                    setPage(1);
                                }}
                            >
                                <SelectTrigger className="h-9 text-xs" aria-label="Pilih Kategori">
                                    <SelectValue placeholder="Semua Kategori" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">Semua Kategori</SelectItem>
                                    {overview.typeOptions.map((t) => (
                                        <SelectItem key={t} value={t}>
                                            {t}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>

                        <div className="w-full sm:w-36">
                            <Select
                                value={merek}
                                onValueChange={(val) => {
                                    setMerek(val);
                                    setPage(1);
                                }}
                            >
                                <SelectTrigger className="h-9 text-xs" aria-label="Pilih Merek">
                                    <SelectValue placeholder="Semua Merek" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">Semua Merek</SelectItem>
                                    {overview.merekOptions.map((m) => (
                                        <SelectItem key={m} value={m}>
                                            {m}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>

                        <div className="w-full sm:w-36">
                            <Select
                                value={owner}
                                onValueChange={(val) => {
                                    setOwner(val);
                                    setPage(1);
                                }}
                            >
                                <SelectTrigger className="h-9 text-xs" aria-label="Pilih Owner SN">
                                    <SelectValue placeholder="Semua Owner" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="all">Semua Owner</SelectItem>
                                    {overview.ownerOptions.map((o) => (
                                        <SelectItem key={o.code} value={o.code}>
                                            {o.label}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>

                        {hasActiveFilters && (
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={handleResetFilters}
                                className="h-9 gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                            >
                                <FilterX className="h-3.5 w-3.5" aria-hidden="true" />
                                Reset Filter
                            </Button>
                        )}
                    </div>

                    {/* Result metadata bar */}
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                        <div className="flex flex-wrap items-center gap-1.5">
                            {statusCode !== 'all' && (
                                <Badge variant="lightPrimary" className="text-[11px]">
                                    Status: {statusCode}
                                </Badge>
                            )}
                            {statusGroup !== 'all' && (
                                <Badge variant="lightPrimary" className="text-[11px]">
                                    Grup Status: {statusGroup}
                                </Badge>
                            )}
                            {itemType !== 'all' && (
                                <Badge variant="outline" className="text-[11px]">
                                    Kategori: {itemType}
                                </Badge>
                            )}
                            {warehouse !== 'all' && (
                                <Badge variant="outline" className="text-[11px]">
                                    Gudang:{' '}
                                    {overview.warehouseMatrix.find(
                                        (w) => w.addressName === warehouse
                                    )?.uiLabel || warehouse}
                                </Badge>
                            )}
                        </div>
                        <span className="tabular-nums">
                            Total:{' '}
                            <strong className="text-foreground">
                                {(viewMode === 'summary'
                                    ? activeModelsData.total
                                    : activeSerialsData.total
                                ).toLocaleString('id-ID')}
                            </strong>{' '}
                            {viewMode === 'summary' ? 'baris model' : 'unit SN'}
                        </span>
                    </div>

                    {/* Error state */}
                    {(modelsQuery.isError || serialsQuery.isError) && (
                        <div
                            role="alert"
                            className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
                        >
                            Gagal memuat data stok NTE. Silakan klik Muat Ulang.
                        </div>
                    )}

                    {/* Active Table */}
                    {viewMode === 'summary' ? (
                        <>
                            <DataTable
                                table={modelTable}
                                isLoading={modelsQuery.isFetching && !modelsQuery.data}
                                emptyMessage="Belum ada ringkasan model NTE yang sesuai dengan filter."
                                maxHeight="36rem"
                            />
                            <DataTablePagination table={modelTable} />
                        </>
                    ) : (
                        <>
                            <DataTable
                                table={serialTable}
                                isLoading={serialsQuery.isFetching && !serialsQuery.data}
                                emptyMessage="Belum ada serial number NTE yang sesuai dengan filter."
                                maxHeight="38rem"
                            />
                            <DataTablePagination table={serialTable} />
                        </>
                    )}
                </CardContent>
            </Card>

            <NteSnDetailSheet
                serialNumber={selectedSn}
                open={sheetOpen}
                onOpenChange={setSheetOpen}
            />

            <NteSyncStatusSheet
                open={syncStatusSheetOpen}
                onOpenChange={setSyncStatusSheetOpen}
                checkpoints={overview.syncSummary.checkpoints}
                totalEnabled={overview.syncSummary.totalEnabled}
                okCount={overview.syncSummary.okCount}
                syncControl={syncControl}
                activeJobId={activeJobId}
                activeJobStatus={activeJobStatus}
                isTriggeringSync={isTriggeringSync}
                onTriggerSync={handleTriggerManualSync}
                onOpenTokenDialog={() => setTokenDialogOpen(true)}
            />

            {syncControl.canManage && (
                <NteScmtTokenDialog
                    open={tokenDialogOpen}
                    onOpenChange={setTokenDialogOpen}
                    onJobStarted={(jobId) => {
                        setActiveJobStatus({
                            status: 'queued',
                            message: 'Menjalankan sinkronisasi awal dengan Tokenx baru...',
                        });
                        setActiveJobId(jobId);
                    }}
                    onTokenSaved={() => {
                        void queryClient.invalidateQueries({ queryKey: queryKeys.nteStock.all });
                    }}
                />
            )}
        </div>
    );
}
