'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import type { StockOpnameLog } from '@/lib/repositories/stock-opname.repository';
import { saveStockOpname } from '../_actions/stock-opname-actions';
import { StockOpnameDetailPane } from './StockOpnameDetailPane';
import { StockOpnameLogTable } from './StockOpnameLogTable';
import { StockOpnameResultDialog, type StockResult } from './StockOpnameResultDialog';
import { StockOpnameUploadZone } from './StockOpnameUploadZone';

interface StockOpnameClientProps {
    user: {
        nik: string;
        role: string;
        warehouseIds?: number[];
    };
    initialLogs?: StockOpnameLog[];
}

export function StockOpnameClient({ user, initialLogs }: StockOpnameClientProps) {
    const [showResultDialog, setShowResultDialog] = useState(false);
    const [warehouseId, setWarehouseId] = useState<number>(0);
    const [warehouseName, setWarehouseName] = useState<string>('');
    const [stockResults, setStockResults] = useState<StockResult[]>([]);
    const [selectedLog, setSelectedLog] = useState<StockOpnameLog | null>(null);
    const [showDetailPane, setShowDetailPane] = useState(false);
    const [refreshTrigger, setRefreshTrigger] = useState(0);
    const [isMatching, setIsMatching] = useState(false);

    const isStaff = user.role.toLowerCase() === 'staff';

    const handlePdfSelected = async (file: File) => {
        setIsMatching(true);
        try {
            const formData = new FormData();
            formData.append('file', file);

            // Server-side authenticity check + authoritative PDF parsing + stock matching
            const res = await fetch('/api/stock-opname', {
                method: 'POST',
                body: formData,
            });

            const json = (await res.json()) as {
                success: boolean;
                warehouse_id?: number;
                warehouse?: string;
                totalRows?: number;
                authenticity?: {
                    status: string;
                    sha256: string;
                };
                data?: StockResult[];
                error?: string;
            };

            if (!res.ok || !json.success) {
                toast.error(json.error ?? 'Gagal memverifikasi atau mencocokkan dokumen PDF.');
                return;
            }

            const results = json.data ?? [];
            const whId = json.warehouse_id ?? 0;
            const whName = json.warehouse ?? '';
            const totalRows = json.totalRows ?? results.length;

            if (results.length === 0 || whId <= 0) {
                toast.error('Tidak ada data material yang cocok atau ditemukan di sistem.');
                return;
            }

            setWarehouseId(whId);
            setWarehouseName(whName);
            setStockResults(results);

            if (isStaff) {
                // Auto-save reconciliation result for staff as pending
                const idemKey = `so_${whId}_${json.authenticity?.sha256?.slice(0, 12) ?? Date.now()}`;
                const saveRes = await saveStockOpname({
                    warehouse_id: whId,
                    warehouse_name: whName,
                    details: results,
                    status: 'pending',
                    idemKey,
                });

                if (!saveRes.success) {
                    toast.error(
                        saveRes.error ?? 'Gagal menyimpan hasil rekonsiliasi stock opname.'
                    );
                    return;
                }

                // Update table to display newly saved log
                handleDataChanged();
                setShowResultDialog(true);
                toast.success(
                    `Dokumen SAP terverifikasi (${totalRows} material) untuk "${whName}" berhasil disimpan otomatis (Pending Approval).`
                );
            } else {
                setShowResultDialog(true);
                toast.success(
                    `Dokumen SAP terverifikasi: berhasil mengekstrak ${totalRows} baris dari BA SO "${whName}".`
                );
            }
        } catch (err) {
            const msg = err instanceof Error ? err.message : 'Gagal menghubungi server.';
            toast.error(msg);
        } finally {
            setIsMatching(false);
        }
    };

    const handleViewDetail = (log: StockOpnameLog) => {
        setSelectedLog(log);
        setShowDetailPane(true);
    };

    const handleDataChanged = () => {
        setRefreshTrigger((prev) => prev + 1);
    };

    return (
        <div className="space-y-6">
            {/* Modern Drag & Drop PDF Upload Area */}
            <StockOpnameUploadZone onFileSelected={handlePdfSelected} disabled={isMatching} />

            {/* Riwayat Log Table */}
            <StockOpnameLogTable
                onViewDetail={handleViewDetail}
                refreshTrigger={refreshTrigger}
                initialLogs={initialLogs}
            />

            {/* Dialog Hasil Parsing & Rekonsiliasi */}
            <StockOpnameResultDialog
                open={showResultDialog}
                onOpenChange={setShowResultDialog}
                warehouseId={warehouseId}
                warehouseName={warehouseName}
                results={stockResults}
                isStaff={isStaff}
                onSaved={handleDataChanged}
            />

            {/* Dialog Detail Log Rekonsiliasi */}
            <StockOpnameDetailPane
                open={showDetailPane}
                onOpenChange={setShowDetailPane}
                log={selectedLog}
                isStaff={isStaff}
                onUpdated={handleDataChanged}
            />
        </div>
    );
}
