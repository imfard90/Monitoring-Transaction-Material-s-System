'use client';

import { Icon } from '@iconify/react';
import { ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import {
    getWarehouseLeaderboard,
    type WarehouseChampionResponse,
} from '../../_actions/dashboard-actions';

export const SidebarWarehouseChampion = () => {
    const [mounted, setMounted] = useState(false);
    const [leaderboardData, setLeaderboardData] = useState<WarehouseChampionResponse | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [hasError, setHasError] = useState(false);
    const [isDialogOpen, setIsDialogOpen] = useState(false);

    const fetchChampion = useCallback(async (showRefreshingState = false) => {
        if (showRefreshingState) setIsRefreshing(true);
        try {
            const res = await getWarehouseLeaderboard();
            if (res.success && res.data) {
                setLeaderboardData(res.data);
                setHasError(false);
            } else {
                setHasError(true);
            }
        } catch {
            setHasError(true);
        } finally {
            setIsLoading(false);
            if (showRefreshingState) setIsRefreshing(false);
        }
    }, []);

    useEffect(() => {
        setMounted(true);
        void fetchChampion();
    }, [fetchChampion]);

    if (!mounted) {
        return (
            <div className="h-11 w-full rounded-lg border border-border bg-muted/30 animate-pulse" />
        );
    }

    const champion = leaderboardData?.champion;
    const leaderboard = leaderboardData?.leaderboard || [];

    return (
        <aside aria-label="Widget Juara Gudang MTMS" className="relative select-none w-full">
            <Dialog
                open={isDialogOpen}
                onOpenChange={(open) => {
                    setIsDialogOpen(open);
                    if (open) {
                        void fetchChampion(true);
                    }
                }}
            >
                <DialogTrigger asChild>
                    <button
                        type="button"
                        aria-label="Buka popup klasemen gudang"
                        className="group flex w-full items-center justify-between gap-2.5 rounded-lg border border-border bg-muted/30 px-2.5 py-2 text-left transition-colors hover:border-primary/40 hover:bg-muted/60 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    >
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-amber-500/15 text-amber-700 dark:text-amber-300">
                                <Icon icon="solar:cup-star-bold" width="15" height="15" />
                            </div>
                            <div className="min-w-0 flex-1">
                                <div className="flex items-center justify-between gap-1.5">
                                    <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                                        Juara Gudang
                                    </span>
                                    {champion && !isLoading && !hasError && (
                                        <span className="font-mono text-xs font-bold text-amber-800 dark:text-amber-300 tabular-nums">
                                            {champion.score}%
                                        </span>
                                    )}
                                </div>
                                <p className="truncate text-xs font-semibold text-foreground">
                                    {isLoading
                                        ? 'Memuat klasemen...'
                                        : hasError
                                          ? 'Klasemen Gudang'
                                          : champion?.name || 'Belum ada data'}
                                </p>
                            </div>
                        </div>
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground group-hover:text-foreground transition-colors" />
                    </button>
                </DialogTrigger>

                {/* Dialog Content: Podium & Full Warehouse Leaderboard */}
                <DialogContent className="sm:max-w-xl max-h-[85dvh] flex flex-col p-0 gap-0 overflow-hidden border border-border">
                    <DialogHeader className="shrink-0 p-5 sm:p-6 pr-12 pb-4 border-b border-border bg-muted/30">
                        <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                                <Icon
                                    icon="solar:cup-star-bold"
                                    width="20"
                                    height="20"
                                    className="text-amber-600 dark:text-amber-400 shrink-0"
                                />
                                <DialogTitle className="text-lg font-bold text-foreground truncate">
                                    Klasemen Performa Gudang MTMS
                                </DialogTitle>
                            </div>
                            <button
                                type="button"
                                onClick={() => void fetchChampion(true)}
                                disabled={isRefreshing}
                                className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-colors disabled:opacity-50 shrink-0 cursor-pointer"
                                title="Muat ulang klasemen"
                                aria-label="Muat ulang data klasemen"
                            >
                                <Icon
                                    icon="solar:restart-bold"
                                    width="16"
                                    height="16"
                                    className={cn(isRefreshing && 'animate-spin text-primary')}
                                />
                            </button>
                        </div>
                        <DialogDescription className="text-xs text-muted-foreground mt-1">
                            Penilaian seimbang berdasarkan rata-rata 4 pilar (30 hari terakhir):
                            Performa Out Lensa, Rekon Lensa, Intech Lensa vs MTMS, dan SLA Rekon
                            (maksimal H+1).
                            {leaderboardData?.updatedAt && (
                                <span className="block mt-1 text-xs text-muted-foreground font-mono">
                                    Terakhir diperbarui:{' '}
                                    {new Date(leaderboardData.updatedAt).toLocaleTimeString(
                                        'id-ID'
                                    )}
                                </span>
                            )}
                        </DialogDescription>
                    </DialogHeader>

                    <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-4">
                        {/* Top 3 Podium */}
                        {leaderboard.length >= 2 && (
                            <div className="grid grid-cols-3 gap-2.5 items-end">
                                {leaderboard[1] && (
                                    <div className="flex flex-col items-center text-center p-2.5 rounded-lg bg-muted/30 border border-border">
                                        <span className="text-[11px] font-bold text-muted-foreground uppercase">
                                            #2 Perak
                                        </span>
                                        <p
                                            className="text-xs font-semibold text-foreground truncate w-full mt-0.5"
                                            title={leaderboard[1].name}
                                        >
                                            {leaderboard[1].name}
                                        </p>
                                        <span className="font-mono text-xs font-bold text-foreground tabular-nums mt-1">
                                            {leaderboard[1].score}%
                                        </span>
                                    </div>
                                )}

                                {leaderboard[0] && (
                                    <div className="flex flex-col items-center text-center p-3 rounded-lg bg-amber-500/10 border border-amber-500/40">
                                        <span className="text-[11px] font-extrabold text-amber-800 dark:text-amber-300 uppercase tracking-wider">
                                            #1 Juara
                                        </span>
                                        <p
                                            className="text-xs font-bold text-foreground truncate w-full mt-0.5"
                                            title={leaderboard[0].name}
                                        >
                                            {leaderboard[0].name}
                                        </p>
                                        <span className="font-mono text-sm font-extrabold text-amber-800 dark:text-amber-300 tabular-nums mt-1">
                                            {leaderboard[0].score}%
                                        </span>
                                    </div>
                                )}

                                {leaderboard[2] && (
                                    <div className="flex flex-col items-center text-center p-2.5 rounded-lg bg-muted/30 border border-border">
                                        <span className="text-[11px] font-bold text-muted-foreground uppercase">
                                            #3 Perunggu
                                        </span>
                                        <p
                                            className="text-xs font-semibold text-foreground truncate w-full mt-0.5"
                                            title={leaderboard[2].name}
                                        >
                                            {leaderboard[2].name}
                                        </p>
                                        <span className="font-mono text-xs font-bold text-foreground tabular-nums mt-1">
                                            {leaderboard[2].score}%
                                        </span>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Detailed Leaderboard Table */}
                        <div className="overflow-x-auto border rounded-lg border-border">
                            <table className="w-full text-xs text-left">
                                <thead className="sticky top-0 bg-slate-200 dark:bg-slate-800 [&_th]:bg-slate-200 dark:[&_th]:bg-slate-800 text-xs uppercase tracking-wider text-slate-700 dark:text-slate-200 border-b border-border font-semibold">
                                    <tr>
                                        <th className="py-2 px-3 text-center w-12">Rank</th>
                                        <th className="py-2 px-3">Gudang</th>
                                        <th className="py-2 px-2 text-center">Out HI</th>
                                        <th className="py-2 px-2 text-center">Rekon</th>
                                        <th className="py-2 px-2 text-center">Intech</th>
                                        <th
                                            className="py-2 px-2 text-center"
                                            title="Ketepatan waktu rekon maksimal H+1 dari tanggal update Lensa"
                                        >
                                            SLA H+1
                                        </th>
                                        <th className="py-2 px-3 text-right">Skor Total</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-border/50">
                                    {leaderboard.map((row, idx) => {
                                        const isChamp = idx === 0;
                                        const isTop3 = idx < 3;

                                        return (
                                            <tr
                                                key={row.key}
                                                className={cn(
                                                    'transition-colors hover:bg-muted/40',
                                                    isChamp ? 'bg-amber-500/5 font-semibold' : ''
                                                )}
                                            >
                                                <td className="py-2 px-3 text-center font-mono font-bold tabular-nums">
                                                    #{idx + 1}
                                                </td>
                                                <td className="py-2 px-3">
                                                    <span
                                                        className="text-foreground truncate max-w-36 block"
                                                        title={row.name}
                                                    >
                                                        {row.name}
                                                    </span>
                                                </td>
                                                <td className="py-2 px-2 text-center font-mono tabular-nums text-muted-foreground">
                                                    {row.outLensa.percentage}%
                                                </td>
                                                <td className="py-2 px-2 text-center font-mono tabular-nums text-muted-foreground">
                                                    {row.rekonLensa.percentage}%
                                                </td>
                                                <td className="py-2 px-2 text-center font-mono tabular-nums text-muted-foreground">
                                                    {row.intechLensaVsMtms.percentage}%
                                                </td>
                                                <td className="py-2 px-2 text-center font-mono tabular-nums text-muted-foreground">
                                                    {row.slaRekon?.percentage ?? 0}%
                                                </td>
                                                <td className="py-2 px-3 text-right">
                                                    <span
                                                        className={cn(
                                                            'inline-flex items-center px-2 py-0.5 rounded-full font-mono text-[11px] font-bold tabular-nums',
                                                            isTop3
                                                                ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/30'
                                                                : 'bg-muted text-foreground'
                                                        )}
                                                    >
                                                        {row.score}%
                                                    </span>
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </DialogContent>
            </Dialog>
        </aside>
    );
};
