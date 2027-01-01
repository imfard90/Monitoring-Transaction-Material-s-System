'use client';

import { Cpu, FilterX, Layers, Warehouse } from 'lucide-react';
import { useMemo } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import type { NteTopModelItem, NteWarehouseMatrixRow } from '@/lib/nte-stock.types';
import { getNteCategoryShortLabel, type NteScopeBucket } from '@/lib/nte-stock-presentation';
import { cn } from '@/lib/utils';

interface NteWarehouseMatrixProps {
    rows: NteWarehouseMatrixRow[];
    categories: string[];
    topModels: NteTopModelItem[];
    scope: NteScopeBucket;
    selectedWarehouse: string;
    selectedItemType: string;
    selectedStatusCode: string;
    onSelectFilter: (patch: {
        warehouse?: string;
        itemType?: string;
        statusGroup?: string;
        statusCode?: string;
        merek?: string;
        search?: string;
        scope?: NteScopeBucket;
    }) => void;
}

interface MatrixStockSubtableProps {
    title: string;
    subtitle: string;
    targetStatusCode: 'AVAILABLE' | 'AVAILABLE ASSET';
    accent: 'success' | 'primary';
    rows: NteWarehouseMatrixRow[];
    categories: string[];
    selectedWarehouse: string;
    selectedItemType: string;
    selectedStatusCode: string;
    onSelectCell: (warehouse: string, itemType: string, statusCode: string) => void;
}

function MatrixStockSubtable({
    title,
    subtitle,
    targetStatusCode,
    accent,
    rows,
    categories,
    selectedWarehouse,
    selectedItemType,
    selectedStatusCode,
    onSelectCell,
}: MatrixStockSubtableProps) {
    const { columnTotals, grandTotal } = useMemo(() => {
        const totals: Record<string, number> = {};
        for (const cat of categories) {
            totals[cat] = 0;
        }
        let overall = 0;
        for (const row of rows) {
            const catMap =
                targetStatusCode === 'AVAILABLE' ? row.availableCategories : row.assetCategories;
            const rowTotal =
                targetStatusCode === 'AVAILABLE' ? row.availableReguler : row.availableAsset;
            overall += rowTotal;
            for (const cat of categories) {
                totals[cat] += catMap[cat] ?? 0;
            }
        }
        return { columnTotals: totals, grandTotal: overall };
    }, [rows, categories, targetStatusCode]);

    const isStatusMatched = selectedStatusCode === targetStatusCode;

    return (
        <div className="border-y border-border/70 bg-card overflow-hidden">
            {/* Subtable header bar */}
            <div
                className={cn(
                    'flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 border-b border-border/70',
                    accent === 'success' ? 'bg-success/5' : 'bg-primary/5'
                )}
            >
                <div className="flex items-center gap-2 min-w-0">
                    <span
                        className={cn(
                            'h-2.5 w-2.5 rounded-full shrink-0',
                            accent === 'success' ? 'bg-success' : 'bg-primary'
                        )}
                        aria-hidden="true"
                    />
                    <span className="text-xs sm:text-sm font-bold tracking-wide text-foreground">
                        {title}
                    </span>
                    <span className="text-xs text-muted-foreground hidden sm:inline">
                        — {subtitle}
                    </span>
                </div>

                <div className="flex items-center gap-2">
                    {grandTotal === 0 && (
                        <span className="text-[11px] text-muted-foreground">
                            Belum ada stok {title.toLowerCase()} pada tab ini
                        </span>
                    )}
                    <Badge
                        variant={
                            grandTotal === 0
                                ? 'gray'
                                : accent === 'success'
                                  ? 'lightSuccess'
                                  : 'lightPrimary'
                        }
                        className="font-bold tabular-nums text-xs"
                    >
                        {grandTotal.toLocaleString('id-ID')} unit
                    </Badge>
                </div>
            </div>

            {rows.length === 0 ? (
                <p className="py-6 text-center text-xs text-muted-foreground">
                    Belum ada data gudang yang dapat diakses.
                </p>
            ) : (
                <div className="overflow-x-auto">
                    <table className="w-full text-xs sm:text-[13px] text-left whitespace-nowrap">
                        <thead className="sticky top-0 z-10 bg-slate-200 dark:bg-slate-800 [&_th]:bg-slate-200 dark:[&_th]:bg-slate-800 text-slate-700 dark:text-slate-200 uppercase text-xs font-semibold border-b border-border">
                            <tr>
                                <th scope="col" className="px-3.5 py-2 min-w-44">
                                    Gudang SO
                                </th>
                                {categories.map((cat) => (
                                    <th
                                        key={`${targetStatusCode}-head-${cat}`}
                                        scope="col"
                                        title={cat}
                                        className="px-2.5 py-2 text-center"
                                    >
                                        {getNteCategoryShortLabel(cat)}
                                    </th>
                                ))}
                                <th scope="col" className="px-3.5 py-2 text-right">
                                    Total
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map((row) => {
                                const catMap =
                                    targetStatusCode === 'AVAILABLE'
                                        ? row.availableCategories
                                        : row.assetCategories;
                                const rowTotal =
                                    targetStatusCode === 'AVAILABLE'
                                        ? row.availableReguler
                                        : row.availableAsset;
                                const isRowActive =
                                    isStatusMatched && selectedWarehouse === row.addressName;

                                return (
                                    <tr
                                        key={`${targetStatusCode}-${row.addressName}`}
                                        className={cn(
                                            'border-b border-border/50 transition-colors',
                                            isRowActive ? 'bg-primary/5' : 'hover:bg-muted/35'
                                        )}
                                    >
                                        <td className="px-3.5 py-2">
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    onSelectCell(
                                                        row.addressName,
                                                        'all',
                                                        targetStatusCode
                                                    )
                                                }
                                                className="flex flex-col text-left group focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary rounded px-1 -mx-1 cursor-pointer"
                                            >
                                                <span
                                                    className={cn(
                                                        'font-semibold group-hover:text-primary transition-colors',
                                                        isRowActive
                                                            ? 'text-primary'
                                                            : 'text-foreground'
                                                    )}
                                                >
                                                    {row.uiLabel}
                                                </span>
                                                <span className="text-[11px] text-muted-foreground">
                                                    SO {row.soName}
                                                </span>
                                            </button>
                                        </td>

                                        {categories.map((cat) => {
                                            const count = catMap[cat] ?? 0;
                                            const isCellActive =
                                                isRowActive && selectedItemType === cat;

                                            return (
                                                <td
                                                    key={`${targetStatusCode}-${row.addressName}-${cat}`}
                                                    className="px-2 py-2 text-center tabular-nums"
                                                >
                                                    {count > 0 ? (
                                                        <button
                                                            type="button"
                                                            onClick={() =>
                                                                onSelectCell(
                                                                    row.addressName,
                                                                    cat,
                                                                    targetStatusCode
                                                                )
                                                            }
                                                            aria-label={`Filter ${title} ${row.uiLabel} ${cat}: ${count} unit`}
                                                            className={cn(
                                                                'inline-flex min-w-8 items-center justify-center rounded-md px-2 py-0.5 text-xs font-semibold transition-colors cursor-pointer',
                                                                isCellActive
                                                                    ? 'bg-primary text-primary-foreground shadow-2xs'
                                                                    : accent === 'success'
                                                                      ? 'bg-success/10 text-success hover:bg-success/20'
                                                                      : 'bg-primary/10 text-primary hover:bg-primary/20'
                                                            )}
                                                        >
                                                            {count.toLocaleString('id-ID')}
                                                        </button>
                                                    ) : (
                                                        <span className="text-muted-foreground">
                                                            —
                                                        </span>
                                                    )}
                                                </td>
                                            );
                                        })}

                                        <td className="px-3.5 py-2 text-right font-bold tabular-nums">
                                            {rowTotal > 0 ? (
                                                <button
                                                    type="button"
                                                    onClick={() =>
                                                        onSelectCell(
                                                            row.addressName,
                                                            'all',
                                                            targetStatusCode
                                                        )
                                                    }
                                                    className="text-foreground hover:text-primary transition-colors cursor-pointer"
                                                >
                                                    {rowTotal.toLocaleString('id-ID')}
                                                </button>
                                            ) : (
                                                <span className="text-muted-foreground font-medium">
                                                    0
                                                </span>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                        <tfoot className="bg-muted/50 border-t border-border/80 font-bold text-foreground">
                            <tr>
                                <td className="px-3.5 py-2 text-xs uppercase tracking-wide text-muted-foreground">
                                    Total {title}
                                </td>
                                {categories.map((cat) => (
                                    <td
                                        key={`${targetStatusCode}-foot-${cat}`}
                                        className="px-2 py-2 text-center tabular-nums text-xs"
                                    >
                                        {(columnTotals[cat] ?? 0) > 0 ? (
                                            columnTotals[cat].toLocaleString('id-ID')
                                        ) : (
                                            <span className="text-muted-foreground font-normal">
                                                0
                                            </span>
                                        )}
                                    </td>
                                ))}
                                <td className="px-3.5 py-2 text-right tabular-nums text-sm">
                                    {grandTotal.toLocaleString('id-ID')}
                                </td>
                            </tr>
                        </tfoot>
                    </table>
                </div>
            )}
        </div>
    );
}

export function NteWarehouseMatrix({
    rows,
    categories,
    topModels,
    scope,
    selectedWarehouse,
    selectedItemType,
    selectedStatusCode,
    onSelectFilter,
}: NteWarehouseMatrixProps) {
    const hasMatrixFilter =
        selectedWarehouse !== 'all' ||
        selectedItemType !== 'all' ||
        selectedStatusCode === 'AVAILABLE' ||
        selectedStatusCode === 'AVAILABLE ASSET';

    const handleCellSelect = (warehouse: string, itemType: string, statusCode: string) => {
        const isAlreadySelected =
            selectedWarehouse === warehouse &&
            selectedItemType === itemType &&
            selectedStatusCode === statusCode;

        if (isAlreadySelected) {
            onSelectFilter({
                warehouse: 'all',
                itemType: 'all',
                statusGroup: 'all',
                statusCode: 'all',
            });
            return;
        }

        onSelectFilter({
            warehouse,
            itemType,
            statusGroup: 'all',
            statusCode,
            scope: scope === 'warehouse' || scope === 'all' ? undefined : 'warehouse',
        });
    };

    return (
        <section
            aria-label="Matriks sebaran gudang dan model NTE teratas"
            className="flex flex-col gap-4 w-full"
        >
            {/* Full-Width Stacked Matrix SO Card */}
            <Card className="p-4 sm:p-5 gap-4 overflow-hidden">
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 pb-3 border-b border-border/60">
                    <div className="flex items-center gap-2.5 min-w-0">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                            <Warehouse className="h-4.5 w-4.5" aria-hidden="true" />
                        </div>
                        <div className="min-w-0">
                            <CardTitle className="text-base sm:text-lg font-bold">
                                Sebaran Gudang SO &amp; Kategori Perangkat
                            </CardTitle>
                            <CardDescription className="text-xs">
                                Matriks stok siap pakai gudang SO (Atas: <strong>Available</strong>{' '}
                                reguler, Bawah: <strong>Available Asset</strong>). Klik sel atau
                                nama gudang untuk memfilter tabel di bawah.
                            </CardDescription>
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                        {scope !== 'warehouse' && (
                            <Badge variant="outline" className="text-[11px] font-normal">
                                Mengacu stok aktif gudang SO
                            </Badge>
                        )}
                        {hasMatrixFilter && (
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() =>
                                    onSelectFilter({
                                        warehouse: 'all',
                                        itemType: 'all',
                                        statusGroup: 'all',
                                        statusCode: 'all',
                                        merek: 'all',
                                    })
                                }
                                className="h-8 gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                            >
                                <FilterX className="h-3.5 w-3.5" aria-hidden="true" />
                                Reset Pilihan
                            </Button>
                        )}
                    </div>
                </CardHeader>

                <CardContent className="p-0 flex flex-col gap-4">
                    {/* Table 1 (Top): AVAILABLE */}
                    <MatrixStockSubtable
                        title="AVAILABLE"
                        subtitle="Stok reguler siap pakai di gudang SO"
                        targetStatusCode="AVAILABLE"
                        accent="success"
                        rows={rows}
                        categories={categories}
                        selectedWarehouse={selectedWarehouse}
                        selectedItemType={selectedItemType}
                        selectedStatusCode={selectedStatusCode}
                        onSelectCell={handleCellSelect}
                    />

                    {/* Table 2 (Bottom): AVAILABLE ASSET */}
                    <MatrixStockSubtable
                        title="AVAILABLE ASSET"
                        subtitle="Stok asset siap pakai di gudang SO"
                        targetStatusCode="AVAILABLE ASSET"
                        accent="primary"
                        rows={rows}
                        categories={categories}
                        selectedWarehouse={selectedWarehouse}
                        selectedItemType={selectedItemType}
                        selectedStatusCode={selectedStatusCode}
                        onSelectCell={handleCellSelect}
                    />
                </CardContent>
            </Card>

            {/* Full-Width Compact Top Models Strip below the two matrix tables */}
            <Card className="p-4 sm:p-5 gap-3">
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-border/60">
                    <div className="flex items-center gap-2.5 min-w-0">
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-secondary/10 text-secondary">
                            <Layers className="h-4 w-4" aria-hidden="true" />
                        </div>
                        <div className="min-w-0">
                            <CardTitle className="text-sm sm:text-base font-bold">
                                Model Perangkat Terbanyak
                            </CardTitle>
                            <CardDescription className="text-xs">
                                Klik kartu model untuk langsung memfilter daftar perangkat di bawah.
                            </CardDescription>
                        </div>
                    </div>
                    <Badge variant="outline" className="text-[11px] shrink-0">
                        <Cpu className="h-3 w-3 mr-1" aria-hidden="true" />
                        Top {topModels.length}
                    </Badge>
                </CardHeader>

                <CardContent className="p-0">
                    {topModels.length === 0 ? (
                        <p className="py-6 text-center text-sm text-muted-foreground">
                            Belum ada data model pada cakupan ini.
                        </p>
                    ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                            {topModels.map((model) => {
                                const readyPct =
                                    model.total > 0
                                        ? Math.round((model.ready / model.total) * 100)
                                        : 0;
                                return (
                                    <button
                                        key={`${model.type}-${model.merek}-${model.typeSn}`}
                                        type="button"
                                        onClick={() =>
                                            onSelectFilter({
                                                itemType: model.type,
                                                merek: model.merek,
                                                search: model.typeSn,
                                            })
                                        }
                                        className="w-full text-left rounded-lg border border-border/70 bg-muted/20 hover:bg-muted/50 hover:border-primary/40 p-3 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                                    >
                                        <div className="flex items-center justify-between gap-2 text-xs mb-1">
                                            <span className="font-semibold text-foreground truncate">
                                                {model.merek} {model.typeSn}
                                            </span>
                                            <span className="font-bold tabular-nums text-foreground shrink-0">
                                                {model.total.toLocaleString('id-ID')}
                                            </span>
                                        </div>
                                        <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground mb-1.5">
                                            <span>{getNteCategoryShortLabel(model.type)}</span>
                                            {scope === 'warehouse' || scope === 'all' ? (
                                                <span className="tabular-nums">
                                                    Siap: {model.ready.toLocaleString('id-ID')} (
                                                    {readyPct}%)
                                                </span>
                                            ) : null}
                                        </div>
                                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                                            <div
                                                className="h-full rounded-full bg-success transition-all duration-300"
                                                style={{
                                                    width: `${
                                                        scope === 'warehouse' || scope === 'all'
                                                            ? readyPct
                                                            : 100
                                                    }%`,
                                                }}
                                            />
                                        </div>
                                    </button>
                                );
                            })}
                        </div>
                    )}
                </CardContent>
            </Card>
        </section>
    );
}
