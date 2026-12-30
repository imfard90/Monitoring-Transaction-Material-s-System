'use client';

import { AlertTriangle, CheckCircle2, Clock, Cpu, HardDrive, Truck, Wrench } from 'lucide-react';
import { Card } from '@/components/ui/card';
import type { NteKpiSummary } from '@/lib/nte-stock.types';
import type { NteScopeBucket } from '@/lib/nte-stock-presentation';
import { cn } from '@/lib/utils';

interface NteKpiStripProps {
    kpis: NteKpiSummary;
    scope: NteScopeBucket;
    activeStatusGroup: string;
    onSelectStatusGroup: (group: string) => void;
}

interface KpiCardConfig {
    key: string;
    title: string;
    value: number;
    subtitle: string;
    icon: React.ComponentType<{ className?: string }>;
    accentText: string;
    accentBg: string;
}

export function NteKpiStrip({
    kpis,
    scope,
    activeStatusGroup,
    onSelectStatusGroup,
}: NteKpiStripProps) {
    const readySubtitle =
        kpis.availableAsset > 0
            ? `${kpis.availableReguler.toLocaleString('id-ID')} Reguler • ${kpis.availableAsset.toLocaleString('id-ID')} Asset`
            : 'Stok reguler siap pakai';

    const cards: KpiCardConfig[] = [];

    if (scope === 'warehouse' || scope === 'all') {
        cards.push(
            {
                key: 'ready',
                title: 'Stok Siap Pakai',
                value: kpis.ready,
                subtitle: readySubtitle,
                icon: CheckCircle2,
                accentText: 'text-success',
                accentBg: 'bg-success/10',
            },
            {
                key: 'in_transit',
                title: 'Dalam Pengiriman',
                value: kpis.inTransit,
                subtitle: 'On Delivery / Refurbished',
                icon: Truck,
                accentText: 'text-info',
                accentBg: 'bg-info/10',
            },
            {
                key: 'allocated',
                title: 'Alokasi & Proses',
                value: kpis.allocatedProcess,
                subtitle: 'Allocated & On Process',
                icon: Clock,
                accentText: 'text-warning',
                accentBg: 'bg-warning/10',
            }
        );
    }

    if (scope === 'technician' || scope === 'all') {
        cards.push({
            key: 'technician',
            title: 'Di Teknisi',
            value: kpis.technician,
            subtitle: 'Posisi In Technician',
            icon: Wrench,
            accentText: 'text-primary dark:text-blue-400',
            accentBg: 'bg-primary/10',
        });
    }

    if (scope === 'technician') {
        cards.push({
            key: 'allocated',
            title: 'Proses Instalasi',
            value: kpis.allocatedProcess,
            subtitle: 'On Process di teknisi',
            icon: Clock,
            accentText: 'text-warning',
            accentBg: 'bg-warning/10',
        });
    }

    if (scope === 'installed' || scope === 'all') {
        cards.push({
            key: 'installed',
            title: 'Terpasang Pelanggan',
            value: kpis.installed,
            subtitle: 'Installed & Siap Dismantle',
            icon: HardDrive,
            accentText: 'text-primary dark:text-blue-400',
            accentBg: 'bg-primary/10',
        });
    }

    if (scope === 'warehouse' || scope === 'all') {
        cards.push({
            key: 'unavailable',
            title: 'Unavailable',
            value: kpis.unavailable,
            subtitle: 'Retur dismantle / non-ready',
            icon: AlertTriangle,
            accentText: 'text-destructive',
            accentBg: 'bg-destructive/10',
        });
    }

    // Add summary total card when focused on technician/installed so strip stays balanced
    if (scope === 'technician' || scope === 'installed') {
        cards.unshift({
            key: 'all',
            title: scope === 'technician' ? 'Total Area Teknisi' : 'Total Area Pelanggan',
            value: kpis.totalScope,
            subtitle: 'Semua perangkat di cakupan ini',
            icon: Cpu,
            accentText: 'text-foreground',
            accentBg: 'bg-muted',
        });
    }

    const gridCols =
        cards.length >= 6
            ? 'grid-cols-2 sm:grid-cols-3 xl:grid-cols-6'
            : cards.length === 4
              ? 'grid-cols-2 lg:grid-cols-4'
              : cards.length === 3
                ? 'grid-cols-1 sm:grid-cols-3'
                : 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-5';

    return (
        <section aria-label="Ringkasan status stok NTE" className={cn('grid gap-3', gridCols)}>
            {cards.map((card) => {
                const IconComp = card.icon;
                const isSelected = card.key !== 'all' && activeStatusGroup === card.key;
                return (
                    <button
                        key={card.key}
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => {
                            if (card.key === 'all') {
                                onSelectStatusGroup('all');
                                return;
                            }
                            onSelectStatusGroup(isSelected ? 'all' : card.key);
                        }}
                        className="text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary rounded-xl group"
                    >
                        <Card
                            className={cn(
                                'p-4 gap-2 h-full transition-all duration-200 cursor-pointer',
                                isSelected
                                    ? 'border-primary bg-primary/5 shadow-sm ring-1 ring-primary/30'
                                    : 'border-border/80 hover:border-primary/40 hover:-translate-y-0.5 motion-reduce:hover:translate-y-0'
                            )}
                        >
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-xs font-medium text-muted-foreground truncate">
                                    {card.title}
                                </span>
                                <span
                                    className={cn(
                                        'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-transform duration-200 group-hover:scale-105',
                                        card.accentBg,
                                        card.accentText
                                    )}
                                >
                                    <IconComp className="h-4 w-4" aria-hidden="true" />
                                </span>
                            </div>
                            <div className="flex items-baseline gap-2">
                                <span
                                    className={cn(
                                        'text-2xl font-bold tracking-tight tabular-nums',
                                        card.accentText
                                    )}
                                >
                                    {card.value.toLocaleString('id-ID')}
                                </span>
                                <span className="text-xs text-muted-foreground">unit</span>
                            </div>
                            <p className="text-[11px] text-muted-foreground truncate">
                                {card.subtitle}
                            </p>
                        </Card>
                    </button>
                );
            })}
        </section>
    );
}
