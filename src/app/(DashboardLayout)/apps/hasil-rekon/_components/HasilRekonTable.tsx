'use client';

import { format } from 'date-fns';
import { FileSpreadsheet, FilterX, Loader2, Pencil } from 'lucide-react';
import { useCallback } from 'react';
import type { DateRange } from 'react-day-picker';
import { DataTable } from '@/app/components/shared/DataTable';
import { DataTablePagination } from '@/app/components/shared/DataTablePagination';
import { DateRangePicker } from '@/app/components/shared/DateRangePicker';
import { SearchableSelect } from '@/app/components/shared/SearchableSelect';
import { usePageFilterEsc } from '@/app/components/shared/usePageFilterEsc';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SearchField } from '@/components/ui/search-field';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import {
    createColumnHelper,
    getCoreRowModel,
    getPaginationRowModel,
    useReactTable,
} from '@/lib/table';
import type { HasilRekonData } from '../_actions/rekon-actions';

interface HasilRekonTableProps {
    data: HasilRekonData[];
    pagination?: {
        total: number;
        page: number;
        pageSize: number;
        totalPages: number;
    };
    onPaginationChange?: (page: number, pageSize: number) => void;
    searchQuery: string;
    onSearchChange: (val: string) => void;
    dateRange?: DateRange;
    onDateRangeChange?: (date: DateRange | undefined) => void;
    warehouseFilter?: string;
    onWarehouseFilterChange?: (val: string) => void;
    typeFilter?: string;
    onTypeFilterChange?: (val: string) => void;
    materialFilter?: string;
    onMaterialFilterChange?: (val: string) => void;
    uniqueWarehouses?: string[];
    uniqueTypes?: string[];
    uniqueMaterials?: string[];
    onClearFilters?: () => void;
    onEditClick?: (row: HasilRekonData) => void;
    onExportClick?: () => void;
    isExporting?: boolean;
}

const columnHelper = createColumnHelper<HasilRekonData>();

export default function HasilRekonTable({
    data,
    pagination,
    onPaginationChange,
    searchQuery,
    onSearchChange,
    dateRange,
    onDateRangeChange,
    warehouseFilter,
    onWarehouseFilterChange,
    typeFilter,
    onTypeFilterChange,
    materialFilter,
    onMaterialFilterChange,
    uniqueWarehouses = [],
    uniqueTypes = [],
    uniqueMaterials = [],
    onClearFilters,
    onEditClick,
    onExportClick,
    isExporting = false,
}: HasilRekonTableProps) {
    const columns = [
        columnHelper.accessor('created_at', {
            header: 'Waktu',
            size: 160,
            cell: (info) => (
                <div className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
                    {info.getValue()
                        ? format(new Date(info.getValue() as string), 'dd MMM yyyy, HH:mm')
                        : '-'}
                </div>
            ),
        }),
        columnHelper.accessor('trx_id', {
            header: 'TRX ID',
            size: 170,
            cell: (info) => (
                <div
                    className="truncate max-w-42.5 font-mono text-xs font-medium tabular-nums"
                    title={info.getValue() || undefined}
                >
                    {info.getValue() || '-'}
                </div>
            ),
        }),
        columnHelper.accessor('warehouse_name', {
            header: 'Gudang',
            size: 130,
            cell: (info) => (
                <div className="whitespace-nowrap text-sm">{info.getValue() || '-'}</div>
            ),
        }),
        columnHelper.accessor('nik', {
            header: () => <div className="text-center">NIK</div>,
            size: 80,
            cell: (info) => (
                <div className="text-center whitespace-nowrap font-mono text-xs tabular-nums">
                    {info.getValue() || '-'}
                </div>
            ),
        }),
        columnHelper.accessor('type', {
            header: () => <div className="text-center">Tipe</div>,
            size: 90,
            cell: (info) => (
                <div className="flex justify-center whitespace-nowrap">
                    <Badge variant="outline" className="capitalize text-xs font-semibold">
                        {info.getValue() || '-'}
                    </Badge>
                </div>
            ),
        }),
        columnHelper.accessor('workorder', {
            header: 'Nomor WO',
            size: 220,
            cell: (info) => (
                <div className="whitespace-normal wrap-break-words font-mono text-xs font-medium">
                    {info.getValue() || '-'}
                </div>
            ),
        }),
        columnHelper.accessor('sap_number', {
            header: 'Nomor SAP',
            size: 130,
            cell: (info) => (
                <div className="whitespace-nowrap font-mono text-xs tabular-nums">
                    {info.getValue() || '-'}
                </div>
            ),
        }),
        columnHelper.accessor('material_code', {
            header: 'Kode Material',
            size: 140,
            cell: (info) => (
                <div className="whitespace-nowrap font-mono text-xs">{info.getValue() || '-'}</div>
            ),
        }),
        columnHelper.accessor('qty', {
            header: () => <div className="text-center whitespace-nowrap">Jumlah</div>,
            size: 65,
            cell: (info) => (
                <div className="text-center whitespace-nowrap font-mono text-sm font-semibold tabular-nums text-foreground">
                    {info.getValue() || 0}
                </div>
            ),
        }),
        columnHelper.display({
            id: 'actions',
            header: () => <div className="text-center">Aksi</div>,
            size: 65,
            cell: (info) => {
                const isLensa = info.row.original.type === 'lensa';
                const isNewRekon = info.row.original.isNewRekon;
                const isDisabled = isLensa || isNewRekon;

                return (
                    <div className="flex justify-center">
                        <TooltipProvider>
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        aria-label="Edit rekonsiliasi"
                                        className="h-8 w-8 text-primary dark:text-blue-400 hover:text-primary/80 dark:hover:text-blue-300 hover:bg-primary/10"
                                        onClick={() => {
                                            if (onEditClick) onEditClick(info.row.original);
                                        }}
                                        disabled={isDisabled}
                                    >
                                        <Pencil className="h-4 w-4" />
                                    </Button>
                                </TooltipTrigger>
                                <TooltipContent>
                                    <p>
                                        {isNewRekon
                                            ? 'Rekon baru tidak dapat diedit'
                                            : isLensa
                                              ? 'Rekon lensa tidak dapat diedit'
                                              : 'Edit Rekon'}
                                    </p>
                                </TooltipContent>
                            </Tooltip>
                        </TooltipProvider>
                    </div>
                );
            },
        }),
    ];

    const paginationState = {
        pageIndex: pagination ? pagination.page - 1 : 0,
        pageSize: pagination ? pagination.pageSize : 20,
    };

    const table = useReactTable({
        data,
        columns,
        getCoreRowModel: getCoreRowModel(),
        getPaginationRowModel: getPaginationRowModel(),
        manualPagination: !!pagination,
        pageCount: pagination ? pagination.totalPages : undefined,
        state: {
            pagination: paginationState,
        },
        initialState: {
            pagination: {
                pageSize: 20,
            },
        },
        onPaginationChange: (updater) => {
            if (typeof updater === 'function') {
                const next = updater(paginationState);
                onPaginationChange?.(next.pageIndex + 1, next.pageSize);
            } else {
                onPaginationChange?.(updater.pageIndex + 1, updater.pageSize);
            }
        },
    });

    const hasActiveFilters = Boolean(
        searchQuery.trim() ||
            dateRange?.from ||
            (warehouseFilter && warehouseFilter !== 'all') ||
            (typeFilter && typeFilter !== 'all') ||
            (materialFilter && materialFilter !== 'all')
    );

    const handleResetAll = useCallback(() => {
        if (onClearFilters) {
            onClearFilters();
        } else {
            onSearchChange('');
            onDateRangeChange?.(undefined);
            onWarehouseFilterChange?.('all');
            onTypeFilterChange?.('all');
            onMaterialFilterChange?.('all');
        }
    }, [
        onClearFilters,
        onSearchChange,
        onDateRangeChange,
        onWarehouseFilterChange,
        onTypeFilterChange,
        onMaterialFilterChange,
    ]);

    usePageFilterEsc({
        isActive: hasActiveFilters,
        onReset: handleResetAll,
    });

    return (
        <div className="space-y-4 flex flex-col flex-1 md:h-full md:min-h-0">
            {/* Toolbar */}
            <div className="flex flex-col sm:flex-row flex-wrap items-center gap-4 shrink-0 p-0.5">
                <div className="flex flex-col sm:flex-row flex-wrap items-center gap-4 flex-1">
                    <SearchField
                        wrapperClassName="w-full sm:w-72 md:w-80 shrink-0"
                        placeholder="Cari TRX, SAP, NIK, atau WO..."
                        className="bg-background"
                        value={searchQuery}
                        onValueChange={onSearchChange}
                        onClear={handleResetAll}
                    />

                    {onDateRangeChange && (
                        <DateRangePicker
                            date={dateRange}
                            setDate={onDateRangeChange}
                            className="w-full sm:w-65 shrink-0"
                        />
                    )}

                    {onWarehouseFilterChange && (
                        <div className="w-full sm:w-50 shrink-0">
                            <SearchableSelect
                                value={warehouseFilter || ''}
                                onValueChange={onWarehouseFilterChange}
                                options={[
                                    { value: 'all', label: 'Semua Gudang' },
                                    ...uniqueWarehouses.map((wh) => ({ value: wh, label: wh })),
                                ]}
                                placeholder="Semua Gudang"
                            />
                        </div>
                    )}

                    {onMaterialFilterChange && (
                        <div className="w-full sm:w-50 shrink-0">
                            <SearchableSelect
                                value={materialFilter || ''}
                                onValueChange={onMaterialFilterChange}
                                options={[
                                    { value: 'all', label: 'Semua Material' },
                                    ...uniqueMaterials.map((mat) => ({ value: mat, label: mat })),
                                ]}
                                placeholder="Semua Material"
                            />
                        </div>
                    )}

                    {onTypeFilterChange && (
                        <div className="w-full sm:w-50 shrink-0">
                            <SearchableSelect
                                value={typeFilter || ''}
                                onValueChange={onTypeFilterChange}
                                options={[
                                    { value: 'all', label: 'Semua Tipe' },
                                    ...uniqueTypes.map((t) => ({
                                        value: t,
                                        label: t.toUpperCase(),
                                    })),
                                ]}
                                placeholder="Semua Tipe"
                            />
                        </div>
                    )}
                </div>

                <div className="flex items-center gap-2 ml-auto shrink-0">
                    {onClearFilters && (
                        <TooltipProvider>
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <Button
                                        variant="outline"
                                        size="icon"
                                        onClick={onClearFilters}
                                        className="bg-background shrink-0"
                                        aria-label="Hapus semua filter"
                                    >
                                        <FilterX className="h-4 w-4 text-muted-foreground" />
                                    </Button>
                                </TooltipTrigger>
                                <TooltipContent>
                                    <p>Hapus semua filter (Esc)</p>
                                </TooltipContent>
                            </Tooltip>
                        </TooltipProvider>
                    )}

                    {onExportClick && (
                        <TooltipProvider>
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <Button
                                        variant="outline"
                                        size="icon"
                                        onClick={onExportClick}
                                        disabled={isExporting}
                                        className="bg-background text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/80 transition-colors shrink-0"
                                        aria-label="Export Data Excel (.xlsx)"
                                    >
                                        {isExporting ? (
                                            <Loader2 className="h-4 w-4 animate-spin" />
                                        ) : (
                                            <FileSpreadsheet className="h-4 w-4" />
                                        )}
                                    </Button>
                                </TooltipTrigger>
                                <TooltipContent>
                                    <p>Export Data Excel (.xlsx)</p>
                                </TooltipContent>
                            </Tooltip>
                        </TooltipProvider>
                    )}
                </div>
            </div>

            {/* Table */}
            <div className="flex-1 md:min-h-0 flex flex-col w-full min-w-0 max-w-full overflow-hidden">
                <DataTable
                    table={table}
                    emptyMessage="Tidak ada data yang ditemukan."
                    className="border-y border-border/70 flex-1 w-full min-w-0 max-w-full overflow-x-auto relative"
                />
            </div>

            {/* Pagination */}
            <div className="py-2 px-1 shrink-0 w-full min-w-0 max-w-full">
                <DataTablePagination table={table} />
            </div>
        </div>
    );
}
