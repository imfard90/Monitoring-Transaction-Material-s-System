import { useEffect, useState } from 'react';
import { StatusBadge } from '@/app/components/shared/StatusBadge';
import { Button } from '@/components/ui/button';
import { ModalDialog } from '@/components/ui/modal-dialog';
import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
} from '@/components/ui/table';
import type { OutMaterialItem, OutMaterialRow } from '@/lib/types/inventory';
import { getOutMaterialItems } from '../_actions/out-material-actions';

interface OutMaterialDetailModalProps {
    row: OutMaterialRow;
    isOpen: boolean;
    onClose: () => void;
}

export default function OutMaterialDetailModal({
    row,
    isOpen,
    onClose,
}: OutMaterialDetailModalProps) {
    const [items, setItems] = useState<OutMaterialItem[]>([]);
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        if (isOpen && row) {
            setLoading(true);
            getOutMaterialItems(Number(row.id)).then((res) => {
                if (res.success) setItems(res.data || []);
                setLoading(false);
            });
        } else {
            setItems([]);
        }
    }, [isOpen, row]);

    if (!row) return null;

    return (
        <ModalDialog
            isOpen={isOpen}
            onClose={onClose}
            title="Detail Pengeluaran Material"
            description="Rincian transaksi dan daftar material yang dialokasikan kepada teknisi."
            className="sm:max-w-175"
            footer={
                <Button type="button" variant="outline" onClick={onClose}>
                    Tutup
                </Button>
            }
        >
            <div className="space-y-5 min-w-0">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 bg-muted/40 border border-border/70 p-4 rounded-xl text-sm">
                    <div>
                        <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-1">
                            NIK Teknisi
                        </p>
                        <p className="font-mono font-semibold text-foreground">
                            {row.nik_teknisi || '-'}
                        </p>
                    </div>
                    <div>
                        <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-1">
                            Nama Teknisi
                        </p>
                        <p className="font-semibold text-foreground">{row.nama_teknisi || '-'}</p>
                    </div>
                    <div>
                        <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-1">
                            ID Reservasi
                        </p>
                        <p className="font-mono font-medium text-foreground">
                            {row.id_reservasi || '-'}
                        </p>
                    </div>
                    <div>
                        <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground mb-1">
                            Nomor SAP
                        </p>
                        <p className="font-mono font-medium text-foreground">
                            {row.sap_number || '-'}
                        </p>
                    </div>
                </div>

                <div className="space-y-2 min-w-0">
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        Daftar Material
                    </h4>
                    <div className="rounded-lg border border-border overflow-x-auto min-w-0">
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead className="w-12 text-center text-xs uppercase">
                                        No
                                    </TableHead>
                                    <TableHead className="text-xs uppercase">Designator</TableHead>
                                    <TableHead className="text-right text-xs uppercase">
                                        Diajukan
                                    </TableHead>
                                    <TableHead className="text-right text-xs uppercase">
                                        Terpakai
                                    </TableHead>
                                    <TableHead className="text-center text-xs uppercase">
                                        Status
                                    </TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {loading ? (
                                    <TableRow>
                                        <TableCell
                                            colSpan={5}
                                            className="text-center py-6 text-muted-foreground"
                                            role="status"
                                        >
                                            Memuat data, mohon tunggu...
                                        </TableCell>
                                    </TableRow>
                                ) : items.length === 0 ? (
                                    <TableRow>
                                        <TableCell
                                            colSpan={5}
                                            className="text-center py-6 text-muted-foreground"
                                            role="status"
                                        >
                                            Tidak ada item yang ditemukan
                                        </TableCell>
                                    </TableRow>
                                ) : (
                                    items.map((item, index) => {
                                        const qtyReq = Number(item.qty_req) || 0;
                                        const qtyUsed = Number(item.qty_used) || 0;
                                        const status = qtyReq === qtyUsed ? 'close' : 'intech';

                                        return (
                                            <TableRow key={item.id}>
                                                <TableCell className="text-center font-mono text-xs text-muted-foreground">
                                                    {index + 1}
                                                </TableCell>
                                                <TableCell className="text-sm">
                                                    <span className="font-mono font-semibold text-primary dark:text-blue-400">
                                                        {item.designator_code || '-'}
                                                    </span>
                                                    {item.material_description && (
                                                        <span className="text-muted-foreground">
                                                            {' '}
                                                            - {item.material_description}
                                                        </span>
                                                    )}
                                                </TableCell>
                                                <TableCell className="text-right font-mono tabular-nums">
                                                    {qtyReq}
                                                </TableCell>
                                                <TableCell className="text-right font-mono tabular-nums">
                                                    {qtyUsed}
                                                </TableCell>
                                                <TableCell className="text-center">
                                                    <StatusBadge status={status} />
                                                </TableCell>
                                            </TableRow>
                                        );
                                    })
                                )}
                            </TableBody>
                        </Table>
                    </div>
                </div>
            </div>
        </ModalDialog>
    );
}
