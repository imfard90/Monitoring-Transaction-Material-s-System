'use client';

import { Check, CheckCircle2, Filter } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/app/components/shared/ConfirmDialog';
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
import { saveStockOpname } from '../_actions/stock-opname-actions';

export interface StockResult {
    material_code: string;
    material_name: string;
    qty_system: number;
    qty_opname: number;
    difference: number;
}

interface Props {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    warehouseId: number;
    warehouseName: string;
    results: StockResult[];
    isStaff: boolean;
    onSaved?: () => void;
}

export function StockOpnameResultDialog({
    open,
    onOpenChange,
    warehouseId,
    warehouseName,
    results,
    isStaff,
    onSaved,
}: Props) {
    const [isSaving, setIsSaving] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [onlyDiff, setOnlyDiff] = useState(false);
    const [confirmAction, setConfirmAction] = useState<'pending' | 'approved' | null>(null);

    // Summary statistics
    const stats = useMemo(() => {
        let matchCount = 0;
        let plusCount = 0;
        let minusCount = 0;
        let totalAbsDiff = 0;

        for (const r of results) {
            totalAbsDiff += Math.abs(r.difference);
            if (r.difference === 0) {
                matchCount++;
            } else if (r.difference > 0) {
                plusCount++;
            } else {
                minusCount++;
            }
        }

        return {
            total: results.length,
            matchCount,
            plusCount,
            minusCount,
            totalAbsDiff,
        };
    }, [results]);

    // Filtered materials
    const filteredResults = useMemo(() => {
        const query = searchQuery.trim().toLowerCase();
        return results.filter((item) => {
            if (onlyDiff && item.difference === 0) return false;
            if (!query) return true;
            return (
                item.material_code.toLowerCase().includes(query) ||
                item.material_name.toLowerCase().includes(query)
            );
        });
    }, [results, searchQuery, onlyDiff]);

    const executeSave = async (status: 'pending' | 'approved') => {
        setIsSaving(true);
        try {
            // Generate idempotency key for safe write
            const idemKey = `so_${warehouseId}_${Date.now()}`;
            const res = await saveStockOpname({
                warehouse_id: warehouseId,
                warehouse_name: warehouseName,
                details: results,
                status,
                idemKey,
            });

            if (!res.success) {
                toast.error(res.error ?? 'Gagal menyimpan data stock opname');
                return;
            }

            toast.success(
                status === 'approved'
                    ? 'Data stock opname berhasil disimpan dan disetujui.'
                    : 'Data stock opname berhasil disimpan (menunggu persetujuan supervisor).'
            );
            setConfirmAction(null);
            onOpenChange(false);
            onSaved?.();
        } catch {
            toast.error('Terjadi kesalahan saat menyimpan data');
        } finally {
            setIsSaving(false);
        }
    };

    return (
        <>
            <Dialog open={open} onOpenChange={onOpenChange}>
                <DialogContent className="sm:max-w-5xl max-h-[90dvh] flex flex-col p-0 gap-0 overflow-hidden border border-border">
                    <DialogHeader className="shrink-0 p-5 sm:p-6 pr-12 pb-4 border-b border-border bg-muted/30">
                        <DialogTitle className="text-lg sm:text-xl font-semibold">
                            Hasil Rekonsiliasi Stock Opname
                        </DialogTitle>
                        <DialogDescription className="text-sm text-muted-foreground">
                            Perbandingan saldo sistem MTMS dengan hasil export BA SO SAP untuk
                            gudang{' '}
                            <span className="font-semibold text-foreground">{warehouseName}</span>.
                            {isStaff && (
                                <span className="block mt-1 text-xs text-amber-700 dark:text-amber-400 font-medium">
                                    Hasil rekonsiliasi telah otomatis disimpan ke sistem sebagai
                                    pengajuan (Pending) dan menunggu peninjauan supervisor/admin.
                                </span>
                            )}
                        </DialogDescription>
                    </DialogHeader>

                    {/* Summary Strip */}
                    <div className="shrink-0 px-5 sm:px-6 pt-4 pb-2 grid grid-cols-2 sm:grid-cols-4 gap-2.5 sm:gap-3">
                        <div className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5">
                            <span className="text-[11px] text-muted-foreground uppercase font-medium block">
                                Total Item
                            </span>
                            <p className="text-lg sm:text-xl font-bold font-mono tabular-nums mt-0.5">
                                {stats.total}
                            </p>
                        </div>
                        <div className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5">
                            <span className="text-[11px] text-muted-foreground uppercase font-medium block">
                                Sesuai (Cocok)
                            </span>
                            <p className="text-lg sm:text-xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400 mt-0.5">
                                {stats.matchCount}
                            </p>
                        </div>
                        <div className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5">
                            <span className="text-[11px] text-muted-foreground uppercase font-medium block">
                                Selisih Fisik (+)
                            </span>
                            <p className="text-lg sm:text-xl font-bold font-mono tabular-nums text-blue-700 dark:text-blue-400 mt-0.5">
                                +{stats.plusCount}
                            </p>
                        </div>
                        <div className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5">
                            <span className="text-[11px] text-muted-foreground uppercase font-medium block">
                                Selisih Fisik (-)
                            </span>
                            <p className="text-lg sm:text-xl font-bold font-mono tabular-nums text-destructive mt-0.5">
                                -{stats.minusCount}
                            </p>
                        </div>
                    </div>

                    {/* Table Filters */}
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
                            {stats.plusCount + stats.minusCount > 0 && (
                                <span className="ml-1 rounded-full bg-background/20 px-1.5 py-0.2 text-[10px] font-bold tabular-nums">
                                    {stats.plusCount + stats.minusCount}
                                </span>
                            )}
                        </Button>
                    </div>

                    {/* Materials Table */}
                    <div className="flex-1 min-h-0 overflow-auto mx-5 sm:mx-6 mb-4 rounded-lg border border-border [&_[data-slot=table-container]]:overflow-visible">
                        <Table>
                            <TableHeader className="border-b border-border">
                                <TableRow className="hover:bg-transparent">
                                    <TableHead>Kode Material</TableHead>
                                    <TableHead>Deskripsi Material</TableHead>
                                    <TableHead className="text-right">Saldo MTMS</TableHead>
                                    <TableHead className="text-right">Fisik (SAP)</TableHead>
                                    <TableHead className="text-right">Deviasi (Selisih)</TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {filteredResults.length === 0 ? (
                                    <TableRow>
                                        <TableCell
                                            colSpan={5}
                                            className="py-8 text-center text-muted-foreground text-xs"
                                        >
                                            Tidak ada material yang sesuai kriteria pencarian.
                                        </TableCell>
                                    </TableRow>
                                ) : (
                                    filteredResults.map((item) => (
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

                    {/* Actions Footer */}
                    <DialogFooter className="shrink-0 mt-0 p-4 sm:px-6 border-t border-border bg-muted/30 flex-col-reverse sm:flex-row sm:items-center sm:justify-between gap-3">
                        <span className="text-xs text-muted-foreground tabular-nums text-center sm:text-left">
                            Menampilkan {filteredResults.length} dari {results.length} material
                        </span>
                        <div className="flex flex-wrap justify-end gap-2">
                            {isStaff ? (
                                <Button variant="default" onClick={() => onOpenChange(false)}>
                                    Tutup
                                </Button>
                            ) : (
                                <>
                                    <Button
                                        variant="outline"
                                        onClick={() => onOpenChange(false)}
                                        disabled={isSaving}
                                    >
                                        Tutup
                                    </Button>
                                    <Button
                                        variant="outline"
                                        onClick={() => setConfirmAction('pending')}
                                        disabled={isSaving}
                                    >
                                        Simpan Sebagai Pending
                                    </Button>
                                    <Button
                                        onClick={() => setConfirmAction('approved')}
                                        disabled={isSaving}
                                        className="gap-2"
                                    >
                                        <CheckCircle2 className="h-4 w-4" />
                                        Simpan & Setujui
                                    </Button>
                                </>
                            )}
                        </div>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Confirmation Dialog (only for non-staff) */}
            {!isStaff && (
                <ConfirmDialog
                    isOpen={confirmAction !== null}
                    onOpenChange={(isOpen) => !isOpen && setConfirmAction(null)}
                    title={
                        confirmAction === 'approved'
                            ? 'Konfirmasi Simpan & Setujui Stock Opname'
                            : 'Konfirmasi Simpan Pengajuan Stock Opname'
                    }
                    description={
                        confirmAction === 'approved'
                            ? `Anda akan menyimpan dan langsung menyetujui rekonsiliasi stock opname untuk gudang "${warehouseName}" (${stats.total} material). Tindakan ini akan tercatat permanen di log audit.`
                            : `Simpan data rekonsiliasi stock opname untuk gudang "${warehouseName}" sebagai pengajuan (Pending)? Supervisor atau Admin akan meninjau hasil sebelum disetujui.`
                    }
                    confirmText={
                        confirmAction === 'approved'
                            ? 'Ya, Simpan & Setujui'
                            : 'Ya, Simpan Pengajuan'
                    }
                    cancelText="Batal & Periksa Kembali"
                    icon={<Check className="h-4 w-4" />}
                    loading={isSaving}
                    onConfirm={() => confirmAction && executeSave(confirmAction)}
                />
            )}
        </>
    );
}
