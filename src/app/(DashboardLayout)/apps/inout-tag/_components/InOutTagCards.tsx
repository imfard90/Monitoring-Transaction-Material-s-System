import { cn } from '@/lib/utils';

interface InOutTagCardsProps {
    counts: {
        requested: number;
        in_transit: number;
        closed: number;
        cancel: number;
    };
    activeFilter: string;
    onFilterChange: (filter: string) => void;
}

export default function InOutTagCards({
    counts,
    activeFilter,
    onFilterChange,
}: InOutTagCardsProps) {
    const segments = [
        {
            id: 'all',
            title: 'Semua Tag',
            value: counts.requested + counts.in_transit + counts.closed + counts.cancel,
            dotColor: 'bg-primary',
        },
        {
            id: 'requested',
            title: 'Permintaan',
            value: counts.requested,
            dotColor: 'bg-info',
        },
        {
            id: 'in_transit',
            title: 'Dalam Transit',
            value: counts.in_transit,
            dotColor: 'bg-warning',
        },
        {
            id: 'closed',
            title: 'Selesai',
            value: counts.closed,
            dotColor: 'bg-success',
        },
        {
            id: 'cancel',
            title: 'Dibatalkan',
            value: counts.cancel,
            dotColor: 'bg-error',
        },
    ];

    return (
        <section
            aria-label="Filter status InOut Tag"
            className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-5 rounded-xl border border-border bg-card overflow-hidden divide-y sm:divide-y-0 sm:divide-x divide-border"
        >
            {segments.map((seg) => {
                const isActive = activeFilter === seg.id;
                return (
                    <button
                        key={seg.id}
                        type="button"
                        aria-pressed={isActive}
                        onClick={() => onFilterChange(seg.id)}
                        className={cn(
                            'group relative flex flex-col justify-between gap-2 px-4 py-3.5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary',
                            isActive
                                ? 'bg-primary/6 dark:bg-primary/12'
                                : 'bg-card hover:bg-muted/40'
                        )}
                    >
                        <div className="flex items-center justify-between gap-2 w-full">
                            <span className="inline-flex items-center gap-2 text-xs font-medium text-muted-foreground">
                                <span
                                    className={cn('h-2 w-2 rounded-full shrink-0', seg.dotColor)}
                                    aria-hidden="true"
                                />
                                <span>{seg.title}</span>
                            </span>
                        </div>
                        <span
                            className={cn(
                                'font-mono text-2xl font-bold tracking-tight tabular-nums',
                                isActive ? 'text-primary dark:text-blue-400' : 'text-foreground'
                            )}
                        >
                            {seg.value.toLocaleString('id-ID')}
                        </span>
                        {isActive && (
                            <span
                                className="absolute inset-x-0 bottom-0 h-0.5 bg-primary dark:bg-blue-400"
                                aria-hidden="true"
                            />
                        )}
                    </button>
                );
            })}
        </section>
    );
}
