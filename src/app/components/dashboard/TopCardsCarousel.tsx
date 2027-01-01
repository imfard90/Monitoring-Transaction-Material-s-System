'use client';

import { Icon } from '@iconify/react';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getDashboardKpis } from '@/app/(DashboardLayout)/_actions/dashboard-actions';
import { Card } from '@/components/ui/card';
import { useNumberCounter } from '@/hooks/use-number-counter';
import { queryKeys } from '@/lib/query-keys';

interface TopCardsCarouselProps {
    kpis: {
        onlineUsers: number;
        requestTag: number;
        transitTag: number;
        closeTag: number;
        returnTek: number;
        intechOpen: number;
        intechClose: number;
        stockInventoryRp?: number;
        stockIntechRp?: number;
        stockNteTifReady?: number;
        stockNteTelkomReady?: number;
    };
}

const kpiConfig = [
    {
        key: 'onlineUsers',
        title: 'Pengguna Online',
        icon: 'solar:users-group-rounded-bold-duotone',
        iconBg: 'bg-primary/10 border-primary/20',
        iconColor: 'text-primary dark:text-blue-400',
        url: '#',
    },
    {
        key: 'stockInventoryRp',
        title: 'Stock Inventory',
        icon: 'solar:box-minimalistic-bold-duotone',
        iconBg: 'bg-primary/10 border-primary/20',
        iconColor: 'text-primary dark:text-blue-400',
        url: '/stock-inventory',
    },
    {
        key: 'stockIntechRp',
        title: 'Stock Intech',
        icon: 'solar:hand-money-bold-duotone',
        iconBg: 'bg-amber-500/10 border-amber-500/20',
        iconColor: 'text-amber-700 dark:text-amber-400',
        url: '/stock-intech',
    },
    {
        key: 'stockNteTifReady',
        title: 'Stock NTE TIF',
        icon: 'solar:server-minimalistic-bold-duotone',
        iconBg: 'bg-sky-500/10 border-sky-500/20',
        iconColor: 'text-sky-700 dark:text-sky-400',
        url: '/stock-nte?tab=tif',
    },
    {
        key: 'stockNteTelkomReady',
        title: 'Stock NTE TELKOM',
        icon: 'solar:server-square-bold-duotone',
        iconBg: 'bg-indigo-500/10 border-indigo-500/20',
        iconColor: 'text-indigo-700 dark:text-indigo-400',
        url: '/stock-nte?tab=telkom',
    },
    {
        key: 'requestTag',
        title: 'Permintaan Tag',
        icon: 'solar:document-add-bold-duotone',
        iconBg: 'bg-sky-500/10 border-sky-500/20',
        iconColor: 'text-sky-700 dark:text-sky-400',
        url: '/apps/inout-tag',
    },
    {
        key: 'transitTag',
        title: 'Tag Transit',
        icon: 'solar:routing-2-bold-duotone',
        iconBg: 'bg-amber-500/10 border-amber-500/20',
        iconColor: 'text-amber-700 dark:text-amber-400',
        url: '/apps/inout-tag',
    },
    {
        key: 'closeTag',
        title: 'Tag Selesai',
        icon: 'solar:check-read-bold-duotone',
        iconBg: 'bg-emerald-500/10 border-emerald-500/20',
        iconColor: 'text-emerald-700 dark:text-emerald-400',
        url: '/apps/inout-tag',
    },
    {
        key: 'returnTek',
        title: 'Retur Teknisi',
        icon: 'solar:refresh-circle-bold-duotone',
        iconBg: 'bg-indigo-500/10 border-indigo-500/20',
        iconColor: 'text-indigo-700 dark:text-indigo-400',
        url: '/form/return-material',
    },
    {
        key: 'intechOpen',
        title: 'Intech Terbuka',
        icon: 'solar:box-bold-duotone',
        iconBg: 'bg-amber-500/10 border-amber-500/20',
        iconColor: 'text-amber-700 dark:text-amber-400',
        url: '/form/out-sap',
    },
    {
        key: 'intechClose',
        title: 'Intech Selesai',
        icon: 'solar:check-circle-bold-duotone',
        iconBg: 'bg-emerald-500/10 border-emerald-500/20',
        iconColor: 'text-emerald-700 dark:text-emerald-400',
        url: '/form/out-sap',
    },
] as const;

type KpiKey = (typeof kpiConfig)[number]['key'];

function formatKpiDisplay(key: string, value: number): { formatted: string; full: string } {
    if (key === 'stockInventoryRp' || key === 'stockIntechRp') {
        const full = new Intl.NumberFormat('id-ID', {
            style: 'currency',
            currency: 'IDR',
            maximumFractionDigits: 0,
        }).format(value || 0);

        if (value >= 1_000_000_000) {
            return {
                formatted: `Rp ${(value / 1_000_000_000).toLocaleString('id-ID', { minimumFractionDigits: 1, maximumFractionDigits: 2 })} M`,
                full,
            };
        }
        if (value >= 1_000_000) {
            return {
                formatted: `Rp ${(value / 1_000_000).toLocaleString('id-ID', { minimumFractionDigits: 1, maximumFractionDigits: 2 })} Jt`,
                full,
            };
        }
        if (value >= 1_000) {
            return {
                formatted: `Rp ${(value / 1_000).toLocaleString('id-ID', { minimumFractionDigits: 0, maximumFractionDigits: 1 })} Rb`,
                full,
            };
        }
        return { formatted: full, full };
    }

    if (key === 'stockNteTifReady' || key === 'stockNteTelkomReady') {
        const val = value ?? 0;
        const countStr = val.toLocaleString('id-ID');
        return {
            formatted: `${countStr} unit`,
            full: `${countStr} unit NTE siap pakai`,
        };
    }

    const val = value ?? 0;
    return {
        formatted: val.toLocaleString('id-ID'),
        full: val.toLocaleString('id-ID'),
    };
}

export function TopCardsCarousel({ kpis: initialKpis }: TopCardsCarouselProps) {
    const { data } = useQuery<TopCardsCarouselProps['kpis']>({
        queryKey: queryKeys.dashboard.kpi(),
        queryFn: async () => {
            const res = await getDashboardKpis();
            if (res.success && res.data) return res.data as TopCardsCarouselProps['kpis'];
            return initialKpis;
        },
        initialData: initialKpis,
        staleTime: 30000,
        refetchInterval: 60000, // Poll every 60 seconds (aligned with 60s Redis TTL)
        refetchOnWindowFocus: false,
    });

    const kpis = data || initialKpis;

    // Create counters at top level (Rules of Hooks)
    const counters = {
        onlineUsers: useNumberCounter(kpis.onlineUsers, (n) =>
            Math.floor(n).toLocaleString('id-ID')
        ),
        stockInventoryRp: useNumberCounter(kpis.stockInventoryRp ?? 0, (n) => {
            const { formatted } = formatKpiDisplay('stockInventoryRp', Math.floor(n));
            return formatted;
        }),
        stockIntechRp: useNumberCounter(kpis.stockIntechRp ?? 0, (n) => {
            const { formatted } = formatKpiDisplay('stockIntechRp', Math.floor(n));
            return formatted;
        }),
        stockNteTifReady: useNumberCounter(kpis.stockNteTifReady ?? 0, (n) => {
            const { formatted } = formatKpiDisplay('stockNteTifReady', Math.floor(n));
            return formatted;
        }),
        stockNteTelkomReady: useNumberCounter(kpis.stockNteTelkomReady ?? 0, (n) => {
            const { formatted } = formatKpiDisplay('stockNteTelkomReady', Math.floor(n));
            return formatted;
        }),
        requestTag: useNumberCounter(kpis.requestTag, (n) => Math.floor(n).toLocaleString('id-ID')),
        transitTag: useNumberCounter(kpis.transitTag, (n) => Math.floor(n).toLocaleString('id-ID')),
        closeTag: useNumberCounter(kpis.closeTag, (n) => Math.floor(n).toLocaleString('id-ID')),
        returnTek: useNumberCounter(kpis.returnTek, (n) => Math.floor(n).toLocaleString('id-ID')),
        intechOpen: useNumberCounter(kpis.intechOpen, (n) => Math.floor(n).toLocaleString('id-ID')),
        intechClose: useNumberCounter(kpis.intechClose, (n) =>
            Math.floor(n).toLocaleString('id-ID')
        ),
    };

    const renderCard = (item: (typeof kpiConfig)[number], index: number) => {
        const rawValue = kpis[item.key as KpiKey] ?? 0;
        const { full } = formatKpiDisplay(item.key, rawValue);
        const { AnimatedNumber } = counters[item.key as KpiKey];

        const cardContent = (
            <Card className="w-full py-3 px-3 rounded-xl border-border/80 shadow-xs transition-colors duration-150 group-hover:border-primary/40">
                <div className="flex items-center gap-2.5 min-w-0">
                    <div className={`rounded-lg p-2 shrink-0 border ${item.iconBg}`}>
                        <Icon icon={item.icon} width={22} height={22} className={item.iconColor} />
                    </div>
                    <div className="flex flex-col min-w-0">
                        <p className="text-xs text-muted-foreground font-medium mb-0.5 truncate">
                            {item.title}
                        </p>
                        <p
                            title={full}
                            className="text-base sm:text-lg font-bold tracking-tight font-mono tabular-nums truncate text-foreground"
                        >
                            <AnimatedNumber />
                        </p>
                    </div>
                </div>
            </Card>
        );

        return (
            <div key={`${item.key}-${index}`} className="w-50 sm:w-53 shrink-0 snap-start py-1">
                <Link
                    href={item.url}
                    className="block group rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 focus-visible:ring-offset-2"
                >
                    {cardContent}
                </Link>
            </div>
        );
    };

    return <CarouselStrip items={kpiConfig} renderCard={renderCard} />;
}

function CarouselStrip({
    items,
    renderCard,
}: {
    items: readonly (typeof kpiConfig)[number][];
    renderCard: (item: (typeof kpiConfig)[number], idx: number) => React.ReactNode;
}) {
    const scrollerRef = useRef<HTMLDivElement>(null);
    const [canScrollLeft, setCanScrollLeft] = useState(false);
    const [canScrollRight, setCanScrollRight] = useState(false);

    const updateScrollState = useCallback(() => {
        const el = scrollerRef.current;
        if (!el) return;
        setCanScrollLeft(el.scrollLeft > 4);
        setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
    }, []);

    useEffect(() => {
        const el = scrollerRef.current;
        if (!el) return;
        updateScrollState();
        const ro = new ResizeObserver(updateScrollState);
        ro.observe(el);
        return () => ro.disconnect();
    }, [updateScrollState]);

    const scrollByStep = (direction: -1 | 1) => {
        const el = scrollerRef.current;
        if (!el) return;
        el.scrollBy({ left: direction * 440, behavior: 'smooth' });
    };

    return (
        <section aria-label="Ringkasan KPI" className="w-full relative group/carousel">
            {canScrollLeft && (
                <button
                    type="button"
                    onClick={() => scrollByStep(-1)}
                    aria-label="Kartu KPI sebelumnya"
                    className="hidden md:inline-flex items-center justify-center size-7 rounded-full border border-border bg-card/95 text-foreground shadow-sm hover:border-primary/40 hover:text-primary transition-colors absolute -left-3 top-1/2 -translate-y-1/2 z-10 cursor-pointer"
                >
                    <ChevronLeft className="size-4" aria-hidden="true" />
                </button>
            )}
            <div
                ref={scrollerRef}
                onScroll={updateScrollState}
                className="flex gap-2.5 overflow-x-auto px-1.5 py-1.5 scroll-px-1.5 scroll-smooth snap-x snap-mandatory"
            >
                {items.map((item, idx) => renderCard(item, idx))}
            </div>
            {canScrollRight && (
                <button
                    type="button"
                    onClick={() => scrollByStep(1)}
                    aria-label="Kartu KPI berikutnya"
                    className="hidden md:inline-flex items-center justify-center size-7 rounded-full border border-border bg-card/95 text-foreground shadow-sm hover:border-primary/40 hover:text-primary transition-colors absolute -right-3 top-1/2 -translate-y-1/2 z-10 cursor-pointer"
                >
                    <ChevronRight className="size-4" aria-hidden="true" />
                </button>
            )}
        </section>
    );
}
