'use client';

import { format } from 'date-fns';
import { id as localeId } from 'date-fns/locale';
import { Check, Filter, XCircle } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/app/components/shared/ConfirmDialog';
import { StatusBadge } from '@/app/components/shared/StatusBadge';
import { Button } from '@/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import { SearchField } from '@/components/ui/search-field';
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import type { StockOpnameLog } from '@/lib/repositories/stock-opname.repository';
import { approveStockOpname, rejectStockOpname } from '../_actions/stock-opname-actions';

interface Props {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    log: StockOpnameLog | null;
    isStaff: boolean;
    onUpdated?: () => void;
}

export function StockOpnameDetailPane({ open, onOpenChange, log, isStaff, onUpdated }: Props) {
    const [isProcessing, setIsProcessing] = useState(false);
    const [showApproveConfirm, setShowApproveConfirm] = useState(false);
    const [showRejectDialog, setShowRejectDialog] = useState(false);
    const [rejectReason, setRejectReason] = useState('');
    const [searchQuery, setSearchQuery] = useState('');
    const [onlyDiff, setOnlyDiff] = useState(false);

    const filteredDetails = useMemo(() => {
        if (!log?.details) return [];
        const query = searchQuery.trim().toLowerCase();
        return log.details.filter((item) => {
            if (onlyDiff && item.difference === 0) return false;
            if (!query) return true;
            return (
                item.material_code.toLowerCase().includes(query) ||
                item.material_name.toLowerCase().includes(query)
            );
        });
    }, [log?.details, searchQuery, onlyDiff]);

    if (!log) return null;

    const handleApprove = async () => {
        setIsProcessing(true);
        try {
            const res = await approveStockOpname({ id: log.id });
            if (!res.success) {
                toast.error(res.error ?? 'Gagal menyetujui stock opname');
                return;
            }
            toast.success(`Stock opname #${log.id} berhasil disetujui.`);
            setShowApproveConfirm(false);
            onOpenChange(false);
            onUpdated?.();
        } catch {
            toast.error('Terjadi kesalahan saat menyetujui');
        } finally {
            setIsProcessing(false);
        }
    };

    const handleReject = async () => {
        if (!rejectReason.trim() || rejectReason.trim().length < 5) {
            toast.error('Alasan penolakan minimal 5 karakter');
            return;
        }

        setIsProcessing(true);
        try {
            const res = await rejectStockOpname({ id: log.id, reason: rejectReason.trim() });
            if (!res.success) {
                toast.error(res.error ?? 'Gagal menolak stock opname');
                return;
            }
            toast.success(`Stock opname #${log.id} ditolak.`);
            setShowRejectDialog(false);
            setRejectReason('');
            onOpenChange(false);
            onUpdated?.();
        } catch {
            toast.error('Terjadi kesalahan saat menolak');
        } finally {
            setIsProcessing(false);
        }
    };

    return (
        <>
            <Dialog open={open} onOpenChange={onOpenChange}>
                <DialogContent className="sm:max-w-6xl max-h-[90dvh] flex flex-col p-0 gap-0 overflow-hidden border border-border">
                    <DialogHeader className="shrink-0 p-5 sm:p-6 pr-12 pb-4 border-b border-border bg-muted/30">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0">
                                <DialogTitle className="text-lg sm:text-xl font-semibold">
                                    Detail Berita Acara Stock Opname #{log.id}
                                </DialogTitle>
                                <DialogDescription className="text-xs text-muted-foreground mt-0.5">
                                    Catatan rekonsiliasi fisik vs sistem di gudang{' '}
                                    {log.warehouse_name}
                                </DialogDescription>
                            </div>
                            <StatusBadge status={log.status} />
                        </div>
                    </DialogHeader>

                    {/* Metadata Overview Strip */}
                    <div className="shrink-0 px-5 sm:px-6 pt-4 pb-2 grid grid-cols-2 sm:grid-cols-4 gap-2.5 sm:gap-3">
                        <div className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
                            <span className="text-[11px] text-muted-foreground uppercase font-medium block">
                                Gudang
                            </span>
                            <p className="font-semibold text-sm mt-0.5 truncate">
                                {log.warehouse_name}
                            </p>
                        </div>
                        <div className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
                            <span className="text-[11px] text-muted-foreground uppercase font-medium block">
                                Dibuat Oleh
                            </span>
                            <p className="font-mono text-sm mt-0.5">{log.created_by}</p>
                            <span className="text-[10px] text-muted-foreground block">
                                {format(log.created_at, 'dd MMM yyyy HH:mm', { locale: localeId })}
                            </span>
                        </div>
                        <div className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
                            <span className="text-[11px] text-muted-foreground uppercase font-medium block">
                                Total Item
                            </span>
                            <p className="font-mono font-semibold text-sm tabular-nums mt-0.5">
                                {log.total_items} Material
                            </p>
                        </div>
                        <div className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
                            <span className="text-[11px] text-muted-foreground uppercase font-medium block">
                                Total Selisih
                            </span>
                            <p
                                className={`font-mono font-semibold text-sm tabular-nums mt-0.5 ${log.total_difference > 0 ? 'text-destructive' : 'text-muted-foreground'}`}
                            >
                                {log.total_difference} Unit
                            </p>
                        </div>
                    </div>

                    {/* Approver / Rejection note banner if available */}
                    {log.approved_by && (
                        <div className="shrink-0 mx-5 sm:mx-6 mt-1 p-3 rounded-lg border bg-muted/30 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                            <div>
                                <span className="font-medium text-foreground">
                                    {log.status === 'approved'
                                        ? 'Disetujui oleh:'
                                        : 'Ditolak oleh:'}{' '}
                                </span>
                                <span className="font-mono font-semibold">{log.approved_by}</span>
                                {log.approved_at && (
                                    <span className="text-muted-foreground ml-2">
                                        pada{' '}
                                        {format(log.approved_at, 'dd MMMM yyyy HH:mm', {
                                            locale: localeId,
                                        })}
                                    </span>
                                )}
                            </div>
                            {log.approval_reason && (
                                <div className="text-destructive font-medium">
                                    Alasan: "{log.approval_reason}"
                                </div>
                            )}
                        </div>
                    )}

                    {/* Table Toolbar */}
                    <div className="shrink-0 px-5 sm:px-6 py-2 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5">
                        <SearchField
                            wrapperClassName="w-full sm:w-72"
                            aria-label="Cari kode atau nama material"
                            placeholder="Cari kode atau nama material..."
                            value={searchQuery}
                            onValueChange={setSearchQuery}
                            onClear={() => setSearchQuery('')}
                            className="h-9 text-xs"
                        />

                        <Button
                            type="button"
                            variant={onlyDiff ? 'default' : 'outline'}
                            size="sm"
                            onClick={() => setOnlyDiff((prev) => !prev)}
                            className="gap-2 self-start sm:self-auto h-9 text-xs"
                        >
                            <Filter className="h-3.5 w-3.5" />
                            {onlyDiff ? 'Tampilkan Semua Item' : 'Hanya Yang Berselisih'}
                        </Button>
                    </div>

                    {/* Materials Table */}
                    <div className="flex-1 min-h-0 overflow-auto mx-5 sm:mx-6 mb-4 rounded-lg border border-border [&_[data-slot=table-container]]:overflow-visible">
                        <Table>
                            <TableHeader className="border-b border-border">
                                <TableRow className="hover:bg-transparent">
                                    <TableHead>Kode Material</TableHead>
                                    <TableHead>Deskripsi Material</TableHead>
                                    <TableHead className="text-right">Qty Sistem MTMS</TableHead>
                                    <TableHead className="text-right">Qty Fisik (SAP)</TableHead>
                                    <TableHead className="text-right">Selisih</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {filteredDetails.length === 0 ? (
                                    <TableRow>
                                        <TableCell
                                            colSpan={5}
                                            className="py-8 text-center text-muted-foreground text-xs"
                                        >
                                            Tidak ada material yang sesuai kriteria pencarian.
                                        </TableCell>
                                    </TableRow>
                                ) : (
                                    filteredDetails.map((item) => (
                                        <TableRow
                                            key={item.material_code}
                                            className="hover:bg-muted/40 transition-colors"
                                        >
                                            <TableCell className="font-mono text-xs font-medium">
                                                {item.material_code}
                                            </TableCell>
                                            <TableCell
                                                className="text-xs text-foreground max-w-xs truncate"
                                                title={item.material_name}
                                            >
                                                {item.material_name || '-'}
                                            </TableCell>
                                            <TableCell className="text-xs text-right font-mono tabular-nums">
                                                {item.qty_system}
                                            </TableCell>
                                            <TableCell className="text-xs text-right font-mono font-medium tabular-nums">
                                                {item.qty_opname}
                                            </TableCell>
                                            <TableCell
                                                className={`text-xs text-right font-mono font-bold tabular-nums ${
                                                    item.difference > 0
                                                        ? 'text-emerald-700 dark:text-emerald-400'
                                                        : item.difference < 0
                                                          ? 'text-destructive'
                                                          : 'text-muted-foreground'
                                                }`}
                                            >
                                                {item.difference > 0
                                                    ? `+${item.difference}`
                                                    : item.difference}
                                            </TableCell>
                                        </TableRow>
                                    ))
                                )}
                            </TableBody>
                        </Table>
                    </div>

                    {/* Footer Actions */}
                    <DialogFooter className="shrink-0 mt-0 p-4 sm:px-6 border-t border-border bg-muted/30 flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-3">
                        <span className="text-xs text-muted-foreground tabular-nums text-center sm:text-left">
                            Menampilkan {filteredDetails.length} dari {log.details.length} material
                        </span>
                        <div className="flex flex-wrap justify-end gap-2">
                            <Button
                                variant="outline"
                                onClick={() => onOpenChange(false)}
                                disabled={isProcessing}
                            >
                                Tutup
                            </Button>
                            {!isStaff && log.status === 'pending' && (
                                <>
                                    <Button
                                        variant="outline"
                                        onClick={() => setShowRejectDialog(true)}
                                        disabled={isProcessing}
                                        className="gap-2 text-destructive hover:bg-destructive/10"
                                    >
                                        <XCircle className="h-4 w-4" />
                                        Tolak
                                    </Button>
                                    <Button
                                        onClick={() => setShowApproveConfirm(true)}
                                        disabled={isProcessing}
                                        className="gap-2"
                                    >
                                        <Check className="h-4 w-4" />
                                        Setujui
                                    </Button>
                                </>
                            )}
                        </div>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Approve Confirmation Dialog */}
            <ConfirmDialog
                isOpen={showApproveConfirm}
                onOpenChange={setShowApproveConfirm}
                title="Konfirmasi Persetujuan Stock Opname"
                description={`Apakah Anda yakin menyetujui dokumen Stock Opname #${log.id} untuk gudang "${log.warehouse_name}"?`}
                confirmText="Ya, Setujui Dokumen"
                cancelText="Batal"
                icon={<Check className="h-4 w-4" />}
                loading={isProcessing}
                onConfirm={handleApprove}
            />

            {/* Reject Reason Dialog */}
            <Dialog open={showRejectDialog} onOpenChange={setShowRejectDialog}>
                <DialogContent className="sm:max-w-md p-0 gap-0 overflow-hidden border border-border rounded-xl">
                    <DialogHeader className="shrink-0 p-5 sm:p-6 pr-12 bg-muted/40 border-b border-border">
                        <DialogTitle className="text-lg font-semibold">
                            Alasan Penolakan
                        </DialogTitle>
                        <DialogDescription className="text-xs text-muted-foreground">
                            Mohon berikan alasan penolakan untuk Stock Opname #{log.id} agar staf
                            gudang dapat melakukan verifikasi ulang.
                        </DialogDescription>
                    </DialogHeader>
                    <div className="space-y-3 p-5 sm:p-6">
                        <Textarea
                            placeholder="Tuliskan catatan atau alasan penolakan (minimal 5 karakter)..."
                            value={rejectReason}
                            onChange={(e) => setRejectReason(e.target.value)}
                            rows={4}
                            className="resize-none text-sm"
                            autoFocus
                        />
                        <div className="flex justify-between items-center text-xs text-muted-foreground tabular-nums">
                            <span>{rejectReason.trim().length} / 5 karakter minimal</span>
                        </div>
                    </div>
                    <DialogFooter className="shrink-0 mt-0 p-4 sm:px-6 bg-muted/30 border-t border-border">
                        <Button
                            variant="outline"
                            onClick={() => setShowRejectDialog(false)}
                            disabled={isProcessing}
                        >
                            Batal
                        </Button>
                        <Button
                            onClick={handleReject}
                            disabled={isProcessing || rejectReason.trim().length < 5}
                            variant="destructive"
                        >
                            {isProcessing ? 'Memproses...' : 'Konfirmasi Tolak'}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    );
}
