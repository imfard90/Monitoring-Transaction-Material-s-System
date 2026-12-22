'use client';

import { useQuery } from '@tanstack/react-query';
import {
    ArrowRight,
    Check,
    Clock,
    Copy,
    History,
    MapPin,
    ShieldCheck,
    User,
    X,
} from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { getNteSerialDetailAction } from '@/app/(DashboardLayout)/_actions/nte-stock-actions';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
    Sheet,
    SheetClose,
    SheetContent,
    SheetDescription,
    SheetHeader,
    SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { formatDateId } from '@/lib/formatters';
import { formatNteTransactionType } from '@/lib/nte-stock-presentation';
import { queryKeys } from '@/lib/query-keys';
import {
    NteConditionBadge,
    NteOwnerBadge,
    NteStatusBadge,
    NteWarrantyBadge,
} from './NteStatusBadge';

interface NteSnDetailSheetProps {
    serialNumber: string | null;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}

export function NteSnDetailSheet({ serialNumber, open, onOpenChange }: NteSnDetailSheetProps) {
    const [copiedField, setCopiedField] = useState<'sn' | 'mac' | null>(null);

    const { data, isLoading, isError } = useQuery({
        queryKey: queryKeys.nteStock.detail(serialNumber ?? ''),
        queryFn: async () => {
            if (!serialNumber) return null;
            const res = await getNteSerialDetailAction(serialNumber);
            if (!res.success) {
                throw new Error(res.error);
            }
            return res.data;
        },
        enabled: open && Boolean(serialNumber),
        staleTime: 30_000,
    });

    const copyValue = async (text: string, field: 'sn' | 'mac') => {
        try {
            await navigator.clipboard.writeText(text);
            setCopiedField(field);
            toast.success(`${field === 'sn' ? 'Serial number' : 'MAC Address'} disalin.`);
            setTimeout(() => setCopiedField(null), 1500);
        } catch {
            toast.error('Gagal menyalin ke clipboard.');
        }
    };

    return (
        <Sheet open={open} onOpenChange={onOpenChange}>
            <SheetContent
                side="right"
                className="w-full sm:max-w-xl p-0 flex flex-col overflow-hidden"
            >
                <SheetHeader className="px-5 py-4 border-b border-border/80 bg-muted/30 shrink-0 pr-12 relative">
                    <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0">
                            <SheetTitle className="text-base sm:text-lg font-bold flex items-center gap-2">
                                <span className="font-mono truncate">
                                    {serialNumber || 'Detail Perangkat NTE'}
                                </span>
                                {serialNumber && (
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon"
                                        className="h-7 w-7 shrink-0"
                                        aria-label="Salin serial number"
                                        onClick={() => copyValue(serialNumber, 'sn')}
                                    >
                                        {copiedField === 'sn' ? (
                                            <Check className="h-3.5 w-3.5 text-success" />
                                        ) : (
                                            <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                                        )}
                                    </Button>
                                )}
                            </SheetTitle>
                            <SheetDescription className="text-xs mt-0.5">
                                Profil aset perangkat, posisi terkini, dan histori perpindahan SCMT.
                            </SheetDescription>
                        </div>
                    </div>
                    <SheetClose asChild>
                        <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            aria-label="Tutup panel detail"
                            className="absolute right-3 top-3.5 h-8 w-8 rounded-full"
                        >
                            <X className="h-4 w-4" aria-hidden="true" />
                        </Button>
                    </SheetClose>
                </SheetHeader>

                <div className="flex-1 overflow-y-auto p-5 space-y-5">
                    {isLoading ? (
                        <div className="space-y-4" role="status" aria-label="Memuat detail SN...">
                            <Skeleton className="h-24 w-full rounded-xl" />
                            <Skeleton className="h-32 w-full rounded-xl" />
                            <Skeleton className="h-48 w-full rounded-xl" />
                        </div>
                    ) : isError ? (
                        <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
                            Gagal memuat detail perangkat. Silakan coba lagi.
                        </div>
                    ) : data ? (
                        <>
                            {/* Ringkasan Identitas */}
                            <section
                                aria-label="Identitas perangkat"
                                className="rounded-xl border border-border/80 bg-card p-4 space-y-3"
                            >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                        <p className="text-xs text-muted-foreground">
                                            {data.itemType} • {data.merek}
                                        </p>
                                        <h3 className="text-base font-bold text-foreground">
                                            {data.typeSn}
                                        </h3>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        <NteStatusBadge status={data.inventoryStatus} />
                                        <NteConditionBadge condition={data.conditionStatus} />
                                        <NteOwnerBadge owner={data.snOwner} />
                                    </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-border/60 text-xs">
                                    <div>
                                        <span className="text-muted-foreground block">
                                            MAC Address
                                        </span>
                                        <div className="flex items-center gap-1 font-mono font-semibold text-foreground">
                                            <span>{data.macAddress || '—'}</span>
                                            {data.macAddress && (
                                                <Button
                                                    type="button"
                                                    variant="ghost"
                                                    size="icon"
                                                    className="h-6 w-6"
                                                    aria-label="Salin MAC Address"
                                                    onClick={() =>
                                                        copyValue(data.macAddress || '', 'mac')
                                                    }
                                                >
                                                    {copiedField === 'mac' ? (
                                                        <Check className="h-3 w-3 text-success" />
                                                    ) : (
                                                        <Copy className="h-3 w-3 text-muted-foreground" />
                                                    )}
                                                </Button>
                                            )}
                                        </div>
                                    </div>
                                    <div>
                                        <span className="text-muted-foreground block">
                                            Deskripsi Item
                                        </span>
                                        <span className="font-mono text-foreground break-all">
                                            {data.itemDescription}
                                        </span>
                                    </div>
                                </div>
                            </section>

                            {/* Posisi & Pemegang */}
                            <section
                                aria-label="Posisi dan pemegang saat ini"
                                className="rounded-xl border border-border/80 bg-card p-4 space-y-3"
                            >
                                <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                                    <MapPin className="h-3.5 w-3.5 text-primary" />
                                    Posisi &amp; Pemegang Perangkat
                                </h4>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                                    <div>
                                        <span className="text-muted-foreground block">
                                            Gudang / Lokasi Saat Ini
                                        </span>
                                        <span className="font-semibold text-foreground">
                                            {data.warehouseLabel}
                                        </span>
                                    </div>
                                    <div>
                                        <span className="text-muted-foreground block">
                                            Gudang Asal Terakhir
                                        </span>
                                        <span className="font-medium text-foreground">
                                            {data.lastWarehouseLabel}
                                        </span>
                                    </div>
                                    <div>
                                        <span className="text-muted-foreground block">
                                            Pemegang ({data.holderType || data.locationType})
                                        </span>
                                        <span className="font-semibold text-foreground flex items-center gap-1">
                                            <User
                                                className="h-3 w-3 text-muted-foreground shrink-0"
                                                aria-hidden="true"
                                            />
                                            {data.holderName || data.holderCode || '—'}
                                        </span>
                                        {data.holderName && data.holderCode && (
                                            <span className="font-mono text-[11px] text-muted-foreground">
                                                ID: {data.holderCode}
                                            </span>
                                        )}
                                    </div>
                                    {(data.woNumber || data.inetNumber) && (
                                        <div>
                                            <span className="text-muted-foreground block">
                                                Data Layanan Pelanggan
                                            </span>
                                            <div className="font-mono text-foreground space-y-0.5">
                                                {data.woNumber && <div>WO: {data.woNumber}</div>}
                                                {data.inetNumber && (
                                                    <div>Inet: {data.inetNumber}</div>
                                                )}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            </section>

                            {/* Info SAP & Garansi */}
                            <section
                                aria-label="Informasi SAP dan garansi"
                                className="rounded-xl border border-border/80 bg-card p-4 space-y-3"
                            >
                                <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                                    <ShieldCheck className="h-3.5 w-3.5 text-success" />
                                    Aset SAP, Pengadaan &amp; Garansi
                                </h4>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                                    <div>
                                        <span className="text-muted-foreground block">
                                            Nomor Aset / Status SAP
                                        </span>
                                        <span className="font-mono font-medium text-foreground">
                                            {data.assetNumber || '—'}{' '}
                                            {data.statusSap ? `(${data.statusSap})` : ''}
                                        </span>
                                    </div>
                                    <div>
                                        <span className="text-muted-foreground block">
                                            Referensi Pembelian (PO)
                                        </span>
                                        <span className="font-mono text-foreground break-all">
                                            {data.purchaseReference || '—'}
                                        </span>
                                    </div>
                                    <div>
                                        <span className="text-muted-foreground block">
                                            Supplier
                                        </span>
                                        <span className="font-medium text-foreground">
                                            {data.supplier || '—'}
                                        </span>
                                    </div>
                                    <div>
                                        <span className="text-muted-foreground block">
                                            Masa Garansi
                                        </span>
                                        <NteWarrantyBadge expiredAt={data.warrantyExpiredAt} />
                                    </div>
                                    <div>
                                        <span className="text-muted-foreground block">
                                            Sinkronisasi Terakhir
                                        </span>
                                        <span className="text-foreground">
                                            {formatDateId(data.lastSyncedAt)}
                                        </span>
                                    </div>
                                    <div>
                                        <span className="text-muted-foreground block">
                                            SCMT Item ID
                                        </span>
                                        <span className="font-mono text-foreground">
                                            {data.scmtItemId || '—'}
                                        </span>
                                    </div>
                                </div>
                            </section>

                            {/* Timeline Log */}
                            <section
                                aria-label="Timeline histori perpindahan"
                                className="rounded-xl border border-border/80 bg-card p-4 space-y-3"
                            >
                                <div className="flex items-center justify-between gap-2">
                                    <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                                        <History className="h-3.5 w-3.5 text-info" />
                                        Histori Perpindahan ({data.timeline.length})
                                    </h4>
                                    <Badge variant="outline" className="text-[10px]">
                                        Sumber: {data.sourceSystem}
                                    </Badge>
                                </div>

                                {data.timeline.length === 0 ? (
                                    <p className="py-4 text-center text-xs text-muted-foreground">
                                        Belum ada catatan transaksi historis untuk SN ini.
                                    </p>
                                ) : (
                                    <ol className="relative border-l border-border ml-2 space-y-4 pl-4 py-1">
                                        {data.timeline.map((log) => (
                                            <li key={log.id} className="relative">
                                                <span
                                                    className="absolute -left-5.25 top-1 h-2.5 w-2.5 rounded-full border-2 border-background bg-primary"
                                                    aria-hidden="true"
                                                />
                                                <div className="flex flex-wrap items-center justify-between gap-1.5">
                                                    <span className="text-xs font-semibold text-foreground">
                                                        {formatNteTransactionType(
                                                            log.typeTransaksi
                                                        )}
                                                    </span>
                                                    <div className="flex items-center gap-1.5">
                                                        <Badge
                                                            variant={
                                                                log.status.toLowerCase() ===
                                                                    'approved' ||
                                                                log.status.toLowerCase() ===
                                                                    'completed'
                                                                    ? 'lightSuccess'
                                                                    : log.status.toLowerCase() ===
                                                                        'cancelled'
                                                                      ? 'lightError'
                                                                      : 'lightWarning'
                                                            }
                                                            className="text-[10px] capitalize py-0"
                                                        >
                                                            {log.status}
                                                        </Badge>
                                                    </div>
                                                </div>

                                                <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                                                    <span className="font-medium text-foreground/90">
                                                        {log.asalLabel || log.asal || '—'}
                                                    </span>
                                                    <ArrowRight
                                                        className="h-3 w-3 shrink-0"
                                                        aria-hidden="true"
                                                    />
                                                    <span className="font-medium text-foreground/90">
                                                        {log.tujuanLabel || log.tujuan || '—'}
                                                    </span>
                                                </div>

                                                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                                                    <span className="inline-flex items-center gap-1">
                                                        <Clock
                                                            className="h-3 w-3"
                                                            aria-hidden="true"
                                                        />
                                                        {formatDateId(log.trxAt)}
                                                    </span>
                                                    <span className="font-mono truncate max-w-52">
                                                        {log.idTransaksi}
                                                    </span>
                                                    {(log.createdByName || log.createdBy) && (
                                                        <span>
                                                            Oleh:{' '}
                                                            {log.createdByName || log.createdBy}
                                                        </span>
                                                    )}
                                                </div>
                                            </li>
                                        ))}
                                    </ol>
                                )}
                            </section>
                        </>
                    ) : (
                        <div className="rounded-xl border border-border p-6 text-center text-sm text-muted-foreground">
                            Data serial number tidak ditemukan atau berada di luar akses gudang
                            Anda.
                        </div>
                    )}
                </div>
            </SheetContent>
        </Sheet>
    );
}
