'use client';

import {
    Activity,
    AlertTriangle,
    CheckCircle2,
    Clock,
    Database,
    KeyRound,
    Loader2,
    Play,
    RefreshCw,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
    Sheet,
    SheetContent,
    SheetDescription,
    SheetHeader,
    SheetTitle,
} from '@/components/ui/sheet';
import { formatDateId } from '@/lib/formatters';
import type {
    NteScmtRunHistoryItem,
    NteScmtSyncControl,
    NteSyncCheckpointItem,
    ScmtSyncJobStatus,
} from '@/lib/nte-stock.types';
import { cn } from '@/lib/utils';

interface NteSyncStatusSheetProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    checkpoints: NteSyncCheckpointItem[];
    totalEnabled: number;
    okCount: number;
    syncControl: NteScmtSyncControl;
    activeJobId: string | null;
    activeJobStatus: ScmtSyncJobStatus | null;
    isTriggeringSync: boolean;
    onTriggerSync: (mode: 'incremental' | 'full_enrich') => void;
    onOpenTokenDialog: () => void;
}

function getCheckpointBadge(cp: NteSyncCheckpointItem, isSuperUser: boolean) {
    const status = cp.status.toUpperCase();
    if (status === 'SUCCESS') {
        return (
            <Badge
                variant="outline"
                className="text-[11px] border-success/40 bg-success/10 text-success"
            >
                OK
            </Badge>
        );
    }
    if (isSuperUser && status === 'AUTH_EXPIRED') {
        return (
            <Badge
                variant="outline"
                className="text-[11px] border-destructive/40 bg-destructive/10 text-destructive"
            >
                Disconnected
            </Badge>
        );
    }
    if (isSuperUser && status === 'FAILED') {
        return (
            <Badge
                variant="outline"
                className="text-[11px] border-destructive/40 bg-destructive/10 text-destructive"
            >
                Failed
            </Badge>
        );
    }
    return (
        <Badge variant="outline" className="text-[11px] text-muted-foreground">
            Last Sync
        </Badge>
    );
}

function getRunStatusBadge(run: NteScmtRunHistoryItem) {
    if (run.status === 'PROCESSED') {
        return (
            <Badge
                variant="outline"
                className="text-[10px] border-success/40 bg-success/10 text-success"
            >
                PROCESSED
            </Badge>
        );
    }
    if (run.status === 'FAILED') {
        return (
            <Badge
                variant="outline"
                className="text-[10px] border-destructive/40 bg-destructive/10 text-destructive"
            >
                FAILED
            </Badge>
        );
    }
    return (
        <Badge
            variant="outline"
            className="text-[10px] border-warning/40 bg-warning/10 text-warning"
        >
            PENDING
        </Badge>
    );
}

export function NteSyncStatusSheet({
    open,
    onOpenChange,
    checkpoints,
    totalEnabled,
    okCount,
    syncControl,
    activeJobId,
    activeJobStatus,
    isTriggeringSync,
    onTriggerSync,
    onOpenTokenDialog,
}: NteSyncStatusSheetProps) {
    const isDisconnected =
        syncControl.isSuperUser &&
        (syncControl.authStatus === 'AUTH_EXPIRED' || syncControl.authStatus === 'UNCONFIGURED');

    const isJobBusy =
        Boolean(activeJobId) &&
        (activeJobStatus?.status === 'queued' || activeJobStatus?.status === 'running');

    return (
        <Sheet open={open} onOpenChange={onOpenChange}>
            <SheetContent
                side="right"
                className="w-full sm:max-w-2xl p-0 flex flex-col overflow-hidden"
            >
                <SheetHeader className="px-5 py-4 border-b border-border/80 bg-muted/30 shrink-0 pr-12">
                    <div className="flex flex-wrap items-center gap-2">
                        <SheetTitle className="text-base sm:text-lg font-bold">
                            Status Sinkronisasi SCMT ({totalEnabled} Gudang)
                        </SheetTitle>
                        {isDisconnected ? (
                            <Badge variant="destructive" className="text-[11px]">
                                Disconnected
                            </Badge>
                        ) : syncControl.isSuperUser && syncControl.authStatus === 'ACTIVE' ? (
                            <Badge
                                variant="outline"
                                className="text-[11px] border-success/40 bg-success/10 text-success"
                            >
                                Connected ({okCount}/{totalEnabled})
                            </Badge>
                        ) : null}
                    </div>
                    <SheetDescription className="text-xs">
                        Jadwal otomatis worker MTMS: 09:00, 13:00, 16:00, 18:00, 20:00 WIB
                        (Incremental) &amp; 23:00 WIB (Full Enrich) via SP ELT PostgreSQL.
                    </SheetDescription>
                </SheetHeader>

                <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
                    {/* Summary + Management Actions */}
                    <div className="rounded-xl border border-border/80 bg-card p-3.5 space-y-3">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                            <div className="flex items-start gap-2">
                                <Clock
                                    className="h-4 w-4 text-primary shrink-0 mt-0.5"
                                    aria-hidden="true"
                                />
                                <div>
                                    <span className="text-muted-foreground block">
                                        Sync Sukses Terakhir
                                    </span>
                                    <span className="font-semibold text-foreground">
                                        {syncControl.lastSyncedAt
                                            ? formatDateId(syncControl.lastSyncedAt)
                                            : 'Belum pernah'}
                                    </span>
                                </div>
                            </div>
                            <div className="flex items-start gap-2">
                                <Activity
                                    className="h-4 w-4 text-primary shrink-0 mt-0.5"
                                    aria-hidden="true"
                                />
                                <div>
                                    <span className="text-muted-foreground block">
                                        Gudang Terpantau
                                    </span>
                                    <span className="font-semibold text-foreground tabular-nums">
                                        {checkpoints
                                            .reduce((sum, c) => sum + c.totalSn, 0)
                                            .toLocaleString('id-ID')}{' '}
                                        SN aktif di {totalEnabled} gudang
                                    </span>
                                </div>
                            </div>
                        </div>

                        {syncControl.canManage && (
                            <div className="pt-2.5 border-t border-border/60 space-y-2.5">
                                {syncControl.tokenUpdatedAt && (
                                    <p className="text-[11px] text-muted-foreground">
                                        Tokenx terakhir diperbarui:{' '}
                                        <span className="font-medium text-foreground">
                                            {formatDateId(syncControl.tokenUpdatedAt)}
                                        </span>
                                        {syncControl.tokenUpdatedBy
                                            ? ` oleh NIK ${syncControl.tokenUpdatedBy}`
                                            : ''}
                                        {syncControl.tokenOwnerLabel
                                            ? ` (${syncControl.tokenOwnerLabel})`
                                            : ''}
                                        {syncControl.tokenExp
                                            ? ` • Kedaluwarsa: ${formatDateId(syncControl.tokenExp)}`
                                            : syncControl.tokenIat
                                              ? ' • Mode: Token sesi otomatis (tanpa batas exp)'
                                              : ''}
                                    </p>
                                )}

                                {isDisconnected && syncControl.lastErrorMessage && (
                                    <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive flex items-start gap-2">
                                        <AlertTriangle
                                            className="h-4 w-4 shrink-0 mt-0.5"
                                            aria-hidden="true"
                                        />
                                        <span>{syncControl.lastErrorMessage}</span>
                                    </div>
                                )}

                                {isJobBusy && (
                                    <div className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs text-foreground flex items-center gap-2">
                                        <Loader2
                                            className="h-4 w-4 text-primary animate-spin shrink-0"
                                            aria-hidden="true"
                                        />
                                        <span>
                                            {activeJobStatus?.status === 'queued' ||
                                            activeJobStatus?.status === 'running'
                                                ? activeJobStatus.message ||
                                                  'Sinkronisasi SCMT sedang berjalan...'
                                                : 'Memproses...'}
                                        </span>
                                    </div>
                                )}

                                <div className="flex flex-wrap items-center gap-2">
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="default"
                                        onClick={() => onTriggerSync('incremental')}
                                        disabled={isTriggeringSync || isJobBusy}
                                        className="h-8 text-xs gap-1.5"
                                    >
                                        {isTriggeringSync || isJobBusy ? (
                                            <Loader2
                                                className="h-3.5 w-3.5 animate-spin"
                                                aria-hidden="true"
                                            />
                                        ) : (
                                            <Play className="h-3.5 w-3.5" aria-hidden="true" />
                                        )}
                                        Sync Sekarang (Incremental)
                                    </Button>

                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        onClick={() => onTriggerSync('full_enrich')}
                                        disabled={isTriggeringSync || isJobBusy}
                                        className="h-8 text-xs gap-1.5"
                                    >
                                        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                                        Full Enrich
                                    </Button>

                                    <Button
                                        type="button"
                                        size="sm"
                                        variant={isDisconnected ? 'destructive' : 'secondary'}
                                        onClick={() => {
                                            onOpenChange(false);
                                            onOpenTokenDialog();
                                        }}
                                        disabled={isTriggeringSync || isJobBusy}
                                        className="h-8 text-xs gap-1.5"
                                    >
                                        <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                                        Perbarui Token &amp; Sync SCMT
                                    </Button>
                                </div>
                            </div>
                        )}
                    </div>

                    {/* 11 Warehouse Checkpoints */}
                    <section className="space-y-2">
                        <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                            <CheckCircle2 className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                            Checkpoint Gudang Aktif ({checkpoints.length})
                        </h3>
                        <div className="rounded-xl border border-border/80 overflow-hidden">
                            <div className="overflow-x-auto">
                                <table className="w-full text-xs">
                                    <thead className="sticky top-0 z-10 bg-slate-200 dark:bg-slate-800 [&_th]:bg-slate-200 dark:[&_th]:bg-slate-800 border-b border-border">
                                        <tr className="text-left text-slate-700 dark:text-slate-200">
                                            <th className="py-2 px-3 font-semibold">Gudang SO</th>
                                            <th className="py-2 px-2 font-semibold">Tab</th>
                                            <th className="py-2 px-2 font-semibold text-right">
                                                SN WH
                                            </th>
                                            <th className="py-2 px-2 font-semibold text-right">
                                                Delta (+/Δ)
                                            </th>
                                            <th className="py-2 px-2 font-semibold">Status</th>
                                            <th className="py-2 px-3 font-semibold">Last Sync</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-border/60">
                                        {checkpoints.map((cp) => (
                                            <tr
                                                key={cp.addressName}
                                                className="hover:bg-muted/20 transition-colors"
                                            >
                                                <td className="py-2 px-3 font-medium text-foreground">
                                                    <div>{cp.uiLabel}</div>
                                                    {syncControl.isSuperUser && cp.errorMessage && (
                                                        <p className="text-[10.5px] text-destructive mt-0.5 line-clamp-2">
                                                            {cp.errorMessage}
                                                        </p>
                                                    )}
                                                </td>
                                                <td className="py-2 px-2">
                                                    <Badge
                                                        variant="outline"
                                                        className={cn(
                                                            'text-[10px] font-semibold uppercase',
                                                            cp.owner === 'tif'
                                                                ? 'border-primary/40 text-primary'
                                                                : 'border-secondary/40 text-secondary'
                                                        )}
                                                    >
                                                        {cp.owner === 'tif' ? 'TIF' : 'TELKOM'}
                                                    </Badge>
                                                </td>
                                                <td className="py-2 px-2 text-right font-semibold tabular-nums">
                                                    {cp.totalSn.toLocaleString('id-ID')}
                                                </td>
                                                <td className="py-2 px-2 text-right text-muted-foreground tabular-nums">
                                                    +{cp.insertedSn} / {cp.updatedSn}
                                                </td>
                                                <td className="py-2 px-2">
                                                    {getCheckpointBadge(
                                                        cp,
                                                        syncControl.isSuperUser
                                                    )}
                                                </td>
                                                <td className="py-2 px-3 text-muted-foreground whitespace-nowrap">
                                                    {cp.lastSyncedAt
                                                        ? formatDateId(cp.lastSyncedAt)
                                                        : '—'}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    </section>

                    {/* Recent SP ELT Batch Runs */}
                    <section className="space-y-2">
                        <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                            <Database className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                            Riwayat Batch SP ELT Terbaru
                        </h3>
                        {syncControl.recentRuns.length === 0 ? (
                            <p className="text-xs text-muted-foreground rounded-lg border border-dashed border-border p-4 text-center">
                                Belum ada batch SP ELT tercatat sejak migrasi 086.
                            </p>
                        ) : (
                            <div className="space-y-2">
                                {syncControl.recentRuns.map((run) => (
                                    <div
                                        key={run.batchId}
                                        className="rounded-lg border border-border/70 bg-card p-3 text-xs space-y-1"
                                    >
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <div className="flex items-center gap-1.5">
                                                {getRunStatusBadge(run)}
                                                <Badge variant="outline" className="text-[10px]">
                                                    {run.sourceAction === 'system'
                                                        ? 'Cron'
                                                        : 'Manual'}
                                                </Badge>
                                                <span className="font-medium text-foreground">
                                                    {run.syncMode === 'full_enrich'
                                                        ? 'Full Enrich'
                                                        : 'Incremental'}
                                                </span>
                                            </div>
                                            <span className="text-muted-foreground">
                                                {formatDateId(run.processedAt ?? run.createdAt)}
                                            </span>
                                        </div>
                                        <div className="text-muted-foreground flex flex-wrap gap-x-3 gap-y-0.5">
                                            <span>Gudang: {run.warehouseCount}</span>
                                            {run.insertedSn !== null && (
                                                <span>
                                                    Hasil: +{run.insertedSn} baru,{' '}
                                                    {run.updatedSn ?? 0} ubah, {run.touchedSn ?? 0}{' '}
                                                    tetap, +{run.newLogItems ?? 0} log
                                                </span>
                                            )}
                                            <span>Oleh: {run.triggeredBy}</span>
                                        </div>
                                        {syncControl.isSuperUser && run.errorMessage && (
                                            <p className="text-[11px] text-destructive">
                                                {run.errorMessage}
                                            </p>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}
                    </section>
                </div>
            </SheetContent>
        </Sheet>
    );
}
