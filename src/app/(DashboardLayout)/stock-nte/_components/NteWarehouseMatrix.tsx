'use client';

import { Cpu, FilterX, Layers, Warehouse } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import type { NteTopModelItem, NteWarehouseMatrixRow } from '@/lib/nte-stock.types';
import type { NteScopeBucket } from '@/lib/nte-stock-presentation';
import { cn } from '@/lib/utils';

interface NteWarehouseMatrixProps {
    rows: NteWarehouseMatrixRow[];
    categories: string[];
    topModels: NteTopModelItem[];
    scope: NteScopeBucket;
    selectedWarehouse: string;
    selectedItemType: string;
    selectedStatusGroup: string;
    onSelectFilter: (patch: {
        warehouse?: string;
        itemType?: string;
        statusGroup?: string;
        merek?: string;
        search?: string;
    }) => void;
}

const SHORT_CATEGORY_LABELS: Record<string, string> = {
    'ACCESS POINT (AP)': 'AP',
    'ADD ON': 'ADD ON',
    ONT: 'ONT',
    STB: 'STB',
    SFP: 'SFP',
    L2SW: 'L2SW',
};

function getCategoryShortLabel(category: string): string {
    return SHORT_CATEGORY_LABELS[category] ?? category;
}

export function NteWarehouseMatrix({
    rows,
    categories,
    topModels,
    scope,
    selectedWarehouse,
    selectedItemType,
    selectedStatusGroup,
    onSelectFilter,
}: NteWarehouseMatrixProps) {
    const hasMatrixFilter =
        selectedWarehouse !== 'all' || selectedItemType !== 'all' || selectedStatusGroup !== 'all';

    const showTransitCol = scope === 'warehouse' || scope === 'all';
    const showUnavailableCol = scope === 'warehouse' || scope === 'all';

    return (
        <section
            aria-label="Matriks sebaran gudang dan model NTE teratas"
            className="grid grid-cols-1 xl:grid-cols-12 gap-4"
        >
            {/* Warehouse x Category Matrix */}
            <Card className="xl:col-span-8 p-4 sm:p-5 gap-3 overflow-hidden">
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-2 border-b border-border/60">
                    <div className="flex items-center gap-2.5 min-w-0">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
                            <Warehouse className="h-4.5 w-4.5" aria-hidden="true" />
                        </div>
                        <div className="min-w-0">
                            <CardTitle className="text-base font-bold">
                                Sebaran Gudang SO &amp; Kategori Perangkat
                            </CardTitle>
                            <CardDescription className="text-xs">
                                Klik nama gudang atau angka pada sel untuk langsung memfilter tabel
                                di bawah.
                            </CardDescription>
                        </div>
                    </div>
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
                                    merek: 'all',
                                })
                            }
                            className="h-8 gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                        >
                            <FilterX className="h-3.5 w-3.5" aria-hidden="true" />
                            Reset Pilihan
                        </Button>
                    )}
                </CardHeader>

                <CardContent className="p-0">
                    {rows.length === 0 ? (
                        <p className="py-8 text-center text-sm text-muted-foreground">
                            Belum ada data gudang pada cakupan ini.
                        </p>
                    ) : (
                        <div className="overflow-x-auto rounded-lg border border-border/70">
                            <table className="w-full text-xs sm:text-sm text-left whitespace-nowrap">
                                <thead className="bg-muted/80 text-muted-foreground uppercase text-[11px] font-semibold border-b border-border/70">
                                    <tr>
                                        <th scope="col" className="px-3 py-2.5">
                                            Gudang SO
                                        </th>
                                        {categories.map((cat) => (
                                            <th
                                                key={cat}
                                                scope="col"
                                                title={cat}
                                                className="px-2.5 py-2.5 text-center"
                                            >
                                                {getCategoryShortLabel(cat)}
                                            </th>
                                        ))}
                                        {showTransitCol && (
                                            <th scope="col" className="px-2.5 py-2.5 text-center">
                                                Transit
                                            </th>
                                        )}
                                        {showUnavailableCol && (
                                            <th scope="col" className="px-2.5 py-2.5 text-center">
                                                Unavail.
                                            </th>
                                        )}
                                        <th scope="col" className="px-3 py-2.5 text-right">
                                            Total
                                        </th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.map((row) => {
                                        const isRowSelected = selectedWarehouse === row.addressName;
                                        return (
                                            <tr
                                                key={row.addressName}
                                                className={cn(
                                                    'border-b border-border/60 last:border-b-0 transition-colors',
                                                    isRowSelected
                                                        ? 'bg-primary/5'
                                                        : 'hover:bg-muted/40'
                                                )}
                                            >
                                                <td className="px-3 py-2">
                                                    <button
                                                        type="button"
                                                        onClick={() =>
                                                            onSelectFilter({
                                                                warehouse: isRowSelected
                                                                    ? 'all'
                                                                    : row.addressName,
                                                                itemType: 'all',
                                                                statusGroup: 'all',
                                                            })
                                                        }
                                                        className="flex flex-col text-left group focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary rounded px-1 -mx-1"
                                                    >
                                                        <span
                                                            className={cn(
                                                                'font-semibold group-hover:text-primary transition-colors',
                                                                isRowSelected
                                                                    ? 'text-primary'
                                                                    : 'text-foreground'
                                                            )}
                                                        >
                                                            {row.uiLabel}
                                                        </span>
                                                        <span className="text-[11px] text-muted-foreground">
                                                            SO {row.soName}
                                                            {row.availableAsset > 0
                                                                ? ` • ${row.availableAsset} Asset`
                                                                : ''}
                                                        </span>
                                                    </button>
                                                </td>

                                                {categories.map((cat) => {
                                                    const cell = row.categories[cat];
                                                    const count = cell?.total ?? 0;
                                                    const isCellActive =
                                                        isRowSelected && selectedItemType === cat;

                                                    return (
                                                        <td
                                                            key={`${row.addressName}-${cat}`}
                                                            className="px-2 py-2 text-center tabular-nums"
                                                        >
                                                            {count > 0 ? (
                                                                <button
                                                                    type="button"
                                                                    onClick={() =>
                                                                        onSelectFilter({
                                                                            warehouse:
                                                                                row.addressName,
                                                                            itemType: cat,
                                                                            statusGroup: 'all',
                                                                        })
                                                                    }
                                                                    aria-label={`Filter ${row.uiLabel} kategori ${cat}: ${count} unit`}
                                                                    className={cn(
                                                                        'inline-flex min-w-8 items-center justify-center rounded-md px-2 py-0.5 text-xs font-semibold transition-colors cursor-pointer',
                                                                        isCellActive
                                                                            ? 'bg-primary text-primary-foreground'
                                                                            : 'bg-muted/60 text-foreground hover:bg-primary/15 hover:text-primary'
                                                                    )}
                                                                >
                                                                    {count.toLocaleString('id-ID')}
                                                                </button>
                                                            ) : (
                                                                <span className="text-muted-foreground/40">
                                                                    —
                                                                </span>
                                                            )}
                                                        </td>
                                                    );
                                                })}

                                                {showTransitCol && (
                                                    <td className="px-2 py-2 text-center tabular-nums">
                                                        {row.inTransit > 0 ? (
                                                            <button
                                                                type="button"
                                                                onClick={() =>
                                                                    onSelectFilter({
                                                                        warehouse: row.addressName,
                                                                        itemType: 'all',
                                                                        statusGroup: 'in_transit',
                                                                    })
                                                                }
                                                                aria-label={`Filter ${row.uiLabel} transit: ${row.inTransit} unit`}
                                                                className="inline-flex min-w-8 items-center justify-center rounded-md bg-info/15 px-2 py-0.5 text-xs font-semibold text-info hover:bg-info/25 cursor-pointer"
                                                            >
                                                                {row.inTransit.toLocaleString(
                                                                    'id-ID'
                                                                )}
                                                            </button>
                                                        ) : (
                                                            <span className="text-muted-foreground/40">
                                                                0
                                                            </span>
                                                        )}
                                                    </td>
                                                )}

                                                {showUnavailableCol && (
                                                    <td className="px-2 py-2 text-center tabular-nums">
                                                        {row.unavailable > 0 ? (
                                                            <button
                                                                type="button"
                                                                onClick={() =>
                                                                    onSelectFilter({
                                                                        warehouse: row.addressName,
                                                                        itemType: 'all',
                                                                        statusGroup: 'unavailable',
                                                                    })
                                                                }
                                                                aria-label={`Filter ${row.uiLabel} unavailable: ${row.unavailable} unit`}
                                                                className="inline-flex min-w-8 items-center justify-center rounded-md bg-destructive/15 px-2 py-0.5 text-xs font-semibold text-destructive hover:bg-destructive/25 cursor-pointer"
                                                            >
                                                                {row.unavailable.toLocaleString(
                                                                    'id-ID'
                                                                )}
                                                            </button>
                                                        ) : (
                                                            <span className="text-muted-foreground/40">
                                                                0
                                                            </span>
                                                        )}
                                                    </td>
                                                )}

                                                <td className="px-3 py-2 text-right font-bold tabular-nums text-foreground">
                                                    {row.total.toLocaleString('id-ID')}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    )}
                </CardContent>
            </Card>

            {/* Top Device Models */}
            <Card className="xl:col-span-4 p-4 sm:p-5 gap-3">
                <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2 border-b border-border/60">
                    <div className="flex items-center gap-2.5 min-w-0">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-secondary/10 text-secondary">
                            <Layers className="h-4.5 w-4.5" aria-hidden="true" />
                        </div>
                        <div className="min-w-0">
                            <CardTitle className="text-base font-bold">Model Terbanyak</CardTitle>
                            <CardDescription className="text-xs">
                                Proporsi unit siap pakai vs non-ready.
                            </CardDescription>
                        </div>
                    </div>
                    <Badge variant="outline" className="text-[11px] shrink-0">
                        <Cpu className="h-3 w-3 mr-1" aria-hidden="true" />
                        Top {topModels.length}
                    </Badge>
                </CardHeader>

                <CardContent className="p-0 flex flex-col gap-2.5">
                    {topModels.length === 0 ? (
                        <p className="py-8 text-center text-sm text-muted-foreground">
                            Belum ada data model pada cakupan ini.
                        </p>
                    ) : (
                        topModels.map((model) => {
                            const readyPct =
                                model.total > 0 ? Math.round((model.ready / model.total) * 100) : 0;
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
                                    className="w-full text-left rounded-lg border border-border/60 bg-muted/20 hover:bg-muted/50 hover:border-primary/40 p-2.5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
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
                                        <span>{getCategoryShortLabel(model.type)}</span>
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
                        })
                    )}
                </CardContent>
            </Card>
        </section>
    );
}
