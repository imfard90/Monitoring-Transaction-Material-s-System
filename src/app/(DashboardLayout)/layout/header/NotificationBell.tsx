'use client';

import { Icon } from '@iconify/react';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { queryKeys } from '@/lib/query-keys';
import { cn } from '@/lib/utils';
import {
    getPendingNotifications,
    type LensaCredentialNotificationItem,
    type NotificationPayload,
    type UrgentNotificationItem,
} from '../../_actions/notification-actions';

function formatNotificationTime(time?: string | Date | null): string {
    if (!time) return '-';
    try {
        const d = new Date(time);
        if (Number.isNaN(d.getTime())) return String(time);
        return new Intl.DateTimeFormat('id-ID', {
            day: 'numeric',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit',
        }).format(d);
    } catch {
        return '-';
    }
}

export default function NotificationBell() {
    const [open, setOpen] = useState(false);

    const { data, isFetching, refetch } = useQuery<NotificationPayload | undefined>({
        queryKey: queryKeys.notifications.pending(),
        queryFn: async () => {
            const res = await getPendingNotifications();
            if (!res.success) throw new Error(res.error || 'Gagal memuat notifikasi');
            return res.data;
        },
        staleTime: 30000,
        refetchInterval: 60000, // Polling setiap 60 detik
    });

    const total = data?.total ?? 0;
    const lensaIssues = data?.lensaIssues ?? [];
    const transactionTotal = data?.transactionTotal ?? Math.max(0, total - lensaIssues.length);
    const categories = data?.categories ?? [];
    const urgentItems = data?.urgentItems ?? [];
    const ownLensaIssue = lensaIssues.find((item) => item.isOwn) ?? null;
    const otherLensaIssues = lensaIssues.filter((item) => !item.isOwn);

    const headerSubtitle =
        lensaIssues.length > 0 && transactionTotal > 0
            ? `${transactionTotal} transaksi · ${lensaIssues.length} kendala akun Lensa`
            : lensaIssues.length > 0
              ? `${lensaIssues.length} kredensial Lensa terkendala`
              : transactionTotal > 0
                ? `${transactionTotal} transaksi memerlukan tindakan`
                : 'Tidak ada notifikasi tertunda';

    const handleItemClick = () => {
        setOpen(false);
    };

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <button
                    type="button"
                    className="relative flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
                >
                    {total > 0 ? (
                        <>
                            <Icon
                                icon="solar:bell-bing-bold-duotone"
                                width="20"
                                className="text-foreground"
                                aria-hidden="true"
                            />
                            <span className="sr-only">Notifikasi operasional dan akun Lensa: </span>
                            {/* Numerical badge */}
                            <span className="absolute -top-1 -right-1 flex min-w-4.5 h-4.5 items-center justify-center rounded-full bg-red-600 px-1 text-[11px] font-bold tabular-nums text-white leading-none">
                                {total > 99 ? '99+' : total}
                            </span>
                            <span className="sr-only"> item memerlukan perhatian</span>
                        </>
                    ) : (
                        <>
                            <Icon icon="solar:bell-linear" width="20" aria-hidden="true" />
                            <span className="sr-only">Notifikasi tanggungan transaksi</span>
                        </>
                    )}
                </button>
            </PopoverTrigger>

            <PopoverContent
                align="end"
                sideOffset={8}
                className="w-90 sm:w-105 rounded-2xl border-border bg-popover/95 p-0 shadow-2xl backdrop-blur-md overflow-hidden text-popover-foreground"
            >
                {/* Popover Header */}
                <div className="flex items-center justify-between border-b border-border/80 px-4 py-3 bg-muted/30">
                    <div className="flex items-center gap-2.5">
                        <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-primary/10 text-primary">
                            <Icon icon="solar:bell-bold-duotone" width="18" />
                        </div>
                        <div>
                            <h4 className="text-sm font-semibold tracking-tight text-foreground">
                                Pusat Notifikasi
                            </h4>
                            <p className="text-[11px] text-muted-foreground">{headerSubtitle}</p>
                        </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                        <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 rounded-lg text-muted-foreground hover:text-foreground"
                            onClick={() => refetch()}
                            title="Segarkan notifikasi"
                            aria-label="Segarkan notifikasi"
                            disabled={isFetching}
                        >
                            <Icon
                                icon="solar:restart-bold"
                                width="16"
                                className={cn(
                                    'transition-transform duration-500',
                                    isFetching && 'animate-spin'
                                )}
                            />
                        </Button>
                    </div>
                </div>

                {/* Lensa Credential Failure Alert Banner */}
                {lensaIssues.length > 0 && (
                    <section
                        aria-label="Peringatan kredensial Lensa terkendala"
                        className="space-y-2 border-b border-border/80 bg-muted/20 p-3"
                    >
                        {ownLensaIssue && (
                            <Link
                                href={ownLensaIssue.href}
                                onClick={handleItemClick}
                                className={cn(
                                    'group block rounded-xl border p-2.5 transition-colors',
                                    ownLensaIssue.severity === 'destructive'
                                        ? 'border-red-500/35 bg-red-50 hover:bg-red-100/80 dark:border-red-500/30 dark:bg-red-950/35 dark:hover:bg-red-950/55'
                                        : 'border-amber-500/35 bg-amber-50 hover:bg-amber-100/80 dark:border-amber-500/30 dark:bg-amber-950/35 dark:hover:bg-amber-950/55'
                                )}
                            >
                                <div className="flex items-start gap-2.5">
                                    <div
                                        className={cn(
                                            'mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg',
                                            ownLensaIssue.severity === 'destructive'
                                                ? 'bg-red-500/15 text-red-700 dark:text-red-300'
                                                : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                        )}
                                    >
                                        <Icon
                                            icon="solar:shield-warning-bold-duotone"
                                            width="16"
                                            aria-hidden="true"
                                        />
                                    </div>
                                    <div className="min-w-0 flex-1">
                                        <div className="flex items-center justify-between gap-2">
                                            <span
                                                className={cn(
                                                    'text-xs font-semibold truncate',
                                                    ownLensaIssue.severity === 'destructive'
                                                        ? 'text-red-900 dark:text-red-200'
                                                        : 'text-amber-950 dark:text-amber-100'
                                                )}
                                            >
                                                Kredensial Lensa Anda Terkendala
                                            </span>
                                            <Badge
                                                variant={
                                                    ownLensaIssue.severity === 'destructive'
                                                        ? 'lightError'
                                                        : 'lightWarning'
                                                }
                                                className="h-4 shrink-0 px-1.5 py-0 text-[10px] font-semibold"
                                            >
                                                {ownLensaIssue.statusText}
                                            </Badge>
                                        </div>
                                        <p
                                            className={cn(
                                                'mt-0.5 text-[11px] leading-snug line-clamp-2',
                                                ownLensaIssue.severity === 'destructive'
                                                    ? 'text-red-800 dark:text-red-300'
                                                    : 'text-amber-900 dark:text-amber-200'
                                            )}
                                        >
                                            Akun{' '}
                                            <span className="font-mono font-semibold">
                                                {ownLensaIssue.lensaUsername}
                                            </span>{' '}
                                            — {ownLensaIssue.message}
                                        </p>
                                        <div className="mt-1.5 flex items-center justify-between text-[10px] font-medium">
                                            <span
                                                className={cn(
                                                    'inline-flex items-center gap-1 group-hover:underline',
                                                    ownLensaIssue.severity === 'destructive'
                                                        ? 'text-red-800 dark:text-red-200'
                                                        : 'text-amber-900 dark:text-amber-200'
                                                )}
                                            >
                                                Perbarui di Profil Saya
                                                <Icon
                                                    icon="solar:alt-arrow-right-linear"
                                                    width="12"
                                                    aria-hidden="true"
                                                />
                                            </span>
                                            {ownLensaIssue.occurredAt && (
                                                <span className="font-mono text-muted-foreground">
                                                    {formatNotificationTime(
                                                        ownLensaIssue.occurredAt
                                                    )}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            </Link>
                        )}

                        {otherLensaIssues.length > 0 && (
                            <Link
                                href="/management/users"
                                onClick={handleItemClick}
                                className="group block rounded-xl border border-amber-500/35 bg-amber-50/90 p-2.5 transition-colors hover:bg-amber-100/80 dark:border-amber-500/30 dark:bg-amber-950/35 dark:hover:bg-amber-950/55"
                            >
                                <div className="flex items-center justify-between gap-2 mb-1.5">
                                    <div className="flex items-center gap-2 min-w-0">
                                        <Icon
                                            icon="solar:danger-triangle-bold-duotone"
                                            width="16"
                                            className="shrink-0 text-amber-700 dark:text-amber-300"
                                            aria-hidden="true"
                                        />
                                        <span className="truncate text-xs font-semibold text-amber-950 dark:text-amber-100">
                                            {otherLensaIssues.length} Akun Lensa PIC Terkendala
                                        </span>
                                    </div>
                                    <span className="shrink-0 text-[10px] font-semibold text-amber-900 group-hover:underline dark:text-amber-200">
                                        Kelola →
                                    </span>
                                </div>
                                <div className="space-y-1">
                                    {otherLensaIssues
                                        .slice(0, 3)
                                        .map((item: LensaCredentialNotificationItem) => (
                                            <div
                                                key={item.id}
                                                className="flex items-center justify-between gap-2 text-[11px]"
                                            >
                                                <span className="truncate text-amber-950/90 dark:text-amber-100/90">
                                                    <span className="font-medium">
                                                        {item.userName}
                                                    </span>{' '}
                                                    <span className="font-mono text-[10px] opacity-80">
                                                        ({item.lensaUsername})
                                                    </span>
                                                </span>
                                                <Badge
                                                    variant={
                                                        item.severity === 'destructive'
                                                            ? 'lightError'
                                                            : 'lightWarning'
                                                    }
                                                    className="h-4 shrink-0 px-1.5 py-0 text-[10px]"
                                                >
                                                    {item.statusText}
                                                </Badge>
                                            </div>
                                        ))}
                                    {otherLensaIssues.length > 3 && (
                                        <p className="text-[10px] text-amber-900/80 dark:text-amber-200/80">
                                            +{otherLensaIssues.length - 3} akun lainnya di Manajemen
                                            Pengguna
                                        </p>
                                    )}
                                </div>
                            </Link>
                        )}
                    </section>
                )}

                {/* 4 Category Quick Cards Grid */}
                <div className="grid grid-cols-2 gap-2 p-3 bg-muted/15 border-b border-border/60">
                    {categories.map((cat) => {
                        const hasItems = cat.count > 0;
                        return (
                            <Link
                                key={cat.id}
                                href={cat.href}
                                onClick={handleItemClick}
                                className={cn(
                                    'group flex flex-col justify-between rounded-xl border p-2.5 transition-all duration-200',
                                    hasItems
                                        ? 'border-border/80 bg-card hover:border-primary/50 hover:bg-muted/40 hover:shadow-xs cursor-pointer'
                                        : 'border-border/40 bg-muted/20 opacity-70 hover:opacity-100'
                                )}
                            >
                                <div className="flex items-center justify-between gap-1 mb-1.5">
                                    <div
                                        className={cn(
                                            'flex h-7 w-7 items-center justify-center rounded-lg bg-muted',
                                            cat.color
                                        )}
                                    >
                                        <Icon icon={cat.icon} width="16" />
                                    </div>
                                    <Badge
                                        variant={cat.badgeVariant}
                                        className={cn(
                                            'text-[10px] px-1.5 py-0 h-4 font-bold',
                                            !hasItems &&
                                                'bg-muted text-muted-foreground border-transparent'
                                        )}
                                    >
                                        {cat.count}
                                    </Badge>
                                </div>
                                <div>
                                    <span className="text-xs font-semibold text-foreground group-hover:text-primary transition-colors block truncate">
                                        {cat.title}
                                    </span>
                                    <span className="text-[10px] text-muted-foreground block truncate">
                                        {cat.badgeLabel}
                                    </span>
                                </div>
                            </Link>
                        );
                    })}
                </div>

                {/* Urgent Items Feed Section */}
                <div className="max-h-65 overflow-y-auto">
                    {urgentItems.length > 0 ? (
                        <div>
                            <div className="px-4 py-2 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase bg-muted/20">
                                Transaksi Mendesak Terbaru
                            </div>
                            <div className="divide-y divide-border/50">
                                {urgentItems.map((item: UrgentNotificationItem) => (
                                    <Link
                                        key={item.id}
                                        href={item.href}
                                        onClick={handleItemClick}
                                        className="flex items-start gap-3 px-4 py-3 hover:bg-muted/50 transition-colors group"
                                    >
                                        <div className="flex-1 min-w-0">
                                            <div className="flex items-center justify-between gap-2 mb-1">
                                                <span className="text-xs font-semibold font-mono text-primary truncate group-hover:underline">
                                                    {item.title}
                                                </span>
                                                <Badge
                                                    variant={item.statusVariant}
                                                    className="text-[10px] px-1.5 py-0 shrink-0 font-medium"
                                                >
                                                    {item.statusText}
                                                </Badge>
                                            </div>
                                            <p className="text-[11px] text-muted-foreground truncate leading-snug">
                                                {item.subtitle}
                                            </p>
                                            <span className="text-[10px] text-muted-foreground/70 font-mono mt-0.5 block">
                                                {formatNotificationTime(item.time)}
                                            </span>
                                        </div>
                                        <Icon
                                            icon="solar:alt-arrow-right-linear"
                                            width="16"
                                            className="text-muted-foreground/50 group-hover:text-primary group-hover:translate-x-0.5 transition-all shrink-0 mt-1"
                                        />
                                    </Link>
                                ))}
                            </div>
                        </div>
                    ) : (
                        <div className="flex flex-col items-center justify-center p-6 text-center">
                            <div
                                className={cn(
                                    'flex h-12 w-12 items-center justify-center rounded-full mb-2.5',
                                    lensaIssues.length > 0
                                        ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
                                        : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                                )}
                            >
                                <Icon
                                    icon={
                                        lensaIssues.length > 0
                                            ? 'solar:danger-triangle-bold-duotone'
                                            : 'solar:check-circle-bold-duotone'
                                    }
                                    width="28"
                                />
                            </div>
                            <h5 className="text-xs font-semibold text-foreground">
                                {lensaIssues.length > 0
                                    ? 'Tidak Ada Tanggungan Transaksi'
                                    : 'Semua Tanggungan Selesai'}
                            </h5>
                            <p className="text-[11px] text-muted-foreground mt-1 max-w-70">
                                {lensaIssues.length > 0
                                    ? 'Segera perbaiki kendala kredensial Lensa di atas agar sinkronisasi otomatis tetap berjalan.'
                                    : 'Tidak ada transaksi Inout Tag, Retur, Out SAP, atau Rekon Lensa yang tertunda.'}
                            </p>
                        </div>
                    )}
                </div>

                {/* Popover Footer */}
                <div className="flex items-center justify-between border-t border-border/80 px-4 py-2.5 bg-muted/20 text-[11px] text-muted-foreground">
                    <span className="flex items-center gap-1.5 font-mono text-[10px]">
                        <span className="inline-block h-1.5 w-1.5 rounded-full bg-emerald-500" />
                        Auto-refresh 60s
                    </span>
                    <span className="text-[11px] text-muted-foreground">Klik untuk membuka</span>
                </div>
            </PopoverContent>
        </Popover>
    );
}
