import { Skeleton } from '@/components/ui/skeleton';

export function DashboardRouteSkeleton() {
    return (
        <div
            className="flex flex-col flex-1 gap-4"
            role="status"
            aria-label="Memuat halaman, mohon tunggu"
        >
            <Skeleton className="h-24 w-full rounded-2xl" />
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                {['kpi-1', 'kpi-2', 'kpi-3', 'kpi-4'].map((id) => (
                    <Skeleton key={id} className="h-24 rounded-xl" />
                ))}
            </div>
            <div className="grid grid-cols-12 gap-4">
                <Skeleton className="col-span-12 lg:col-span-8 h-80 rounded-xl" />
                <Skeleton className="col-span-12 lg:col-span-4 h-80 rounded-xl" />
            </div>
        </div>
    );
}

export function TableRouteSkeleton() {
    return (
        <div
            className="flex flex-col flex-1 gap-4"
            role="status"
            aria-label="Memuat data halaman, mohon tunggu"
        >
            <Skeleton className="h-14 w-full rounded-xl" />
            <div className="rounded-xl border border-border/70 bg-card p-4 sm:p-6 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="space-y-2">
                        <Skeleton className="h-6 w-48" />
                        <Skeleton className="h-4 w-72" />
                    </div>
                    <div className="flex gap-2">
                        <Skeleton className="h-9 w-52 rounded-lg" />
                        <Skeleton className="h-9 w-36 rounded-lg" />
                    </div>
                </div>
                <div className="space-y-2.5 pt-2">
                    <Skeleton className="h-10 w-full rounded-md" />
                    {['row-1', 'row-2', 'row-3', 'row-4', 'row-5', 'row-6', 'row-7', 'row-8'].map(
                        (id) => (
                            <Skeleton key={id} className="h-11 w-full rounded-md" />
                        )
                    )}
                </div>
            </div>
        </div>
    );
}

export function FormRouteSkeleton() {
    return (
        <div
            className="flex flex-col flex-1 gap-4"
            role="status"
            aria-label="Memuat formulir, mohon tunggu"
        >
            <Skeleton className="h-14 w-full rounded-xl" />
            <div className="rounded-xl border border-border/70 bg-card p-6 space-y-5">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <Skeleton className="h-12 w-full rounded-lg" />
                    <Skeleton className="h-12 w-full rounded-lg" />
                    <Skeleton className="h-12 w-full rounded-lg" />
                    <Skeleton className="h-12 w-full rounded-lg" />
                </div>
                <Skeleton className="h-48 w-full rounded-lg" />
            </div>
        </div>
    );
}
