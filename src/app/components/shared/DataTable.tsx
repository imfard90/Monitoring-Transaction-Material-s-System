import { Skeleton } from '@/components/ui/skeleton';
import { flexRender, type Row, type RowData, type Table } from '@/lib/table';
import { cn } from '@/lib/utils';

interface DataTableProps<TData extends RowData> {
    table: Table<TData>;
    isLoading?: boolean;
    emptyMessage?: string;
    className?: string;
    tableClassName?: string;
    maxHeight?: string;
    skeletonRowCount?: number;
    rowClassName?: (row: Row<TData>) => string;
}

export function DataTable<TData extends RowData>({
    table,
    isLoading = false,
    emptyMessage = 'Belum ada data yang ditemukan.',
    className,
    tableClassName,
    maxHeight,
    skeletonRowCount = 5,
    rowClassName,
}: DataTableProps<TData>) {
    const rows = table.getRowModel().rows;

    return (
        <section
            // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard access for horizontally/vertically scrollable table viewport
            tabIndex={0}
            aria-label="Tabel data dapat digulir"
            className={cn(
                'w-full min-w-0 max-w-full overflow-x-auto border-y border-border/70 [overflow-anchor:auto] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40',
                className
            )}
            style={maxHeight ? { maxHeight } : undefined}
            aria-busy={isLoading}
            data-scroll-anchor="true"
        >
            <table
                className={cn(
                    'w-full text-sm text-left text-muted-foreground whitespace-nowrap',
                    tableClassName
                )}
            >
                <thead className="text-xs text-slate-700 dark:text-slate-200 uppercase tracking-wider bg-slate-200 dark:bg-slate-800 border-b border-border sticky top-0 z-20">
                    {table.getHeaderGroups().map((headerGroup) => (
                        <tr key={headerGroup.id}>
                            {headerGroup.headers.map((header) => (
                                <th
                                    key={header.id}
                                    className="px-3 py-2.5 font-semibold bg-slate-200 dark:bg-slate-800 border-b border-border"
                                    style={
                                        header.column.columnDef.size
                                            ? { width: header.column.columnDef.size }
                                            : undefined
                                    }
                                    scope="col"
                                >
                                    {header.isPlaceholder
                                        ? null
                                        : flexRender(
                                              header.column.columnDef.header,
                                              header.getContext()
                                          )}
                                </th>
                            ))}
                        </tr>
                    ))}
                </thead>
                <tbody>
                    {isLoading ? (
                        Array.from({ length: skeletonRowCount }, (_, n) => n).map((rowNum) => (
                            <tr
                                key={`skeleton-${rowNum}`}
                                className="bg-background border-b border-border/60"
                            >
                                {table.getAllColumns().map((column, colIdx) => (
                                    <td
                                        key={column.id}
                                        className="px-3 py-2"
                                        style={
                                            column.columnDef.size
                                                ? { width: column.columnDef.size }
                                                : undefined
                                        }
                                    >
                                        <Skeleton className="h-4 w-full min-w-12.5 max-w-50" />
                                        {rowNum === 0 && colIdx === 0 && (
                                            <span className="sr-only" role="status">
                                                Memuat data...
                                            </span>
                                        )}
                                    </td>
                                ))}
                            </tr>
                        ))
                    ) : rows.length === 0 ? (
                        <tr>
                            <td
                                colSpan={table.getAllColumns().length}
                                className="px-3 py-8 text-center text-muted-foreground"
                                role="status"
                            >
                                {emptyMessage}
                            </td>
                        </tr>
                    ) : (
                        rows.map((row) => (
                            <tr
                                key={row.id}
                                className={cn(
                                    'bg-background border-b border-border/60 hover:bg-muted/40 transition-colors motion-reduce:transition-none',
                                    rowClassName?.(row)
                                )}
                            >
                                {row.getVisibleCells().map((cell) => (
                                    <td
                                        key={cell.id}
                                        className="px-3 py-1.5"
                                        style={
                                            cell.column.columnDef.size
                                                ? { width: cell.column.columnDef.size }
                                                : undefined
                                        }
                                    >
                                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                                    </td>
                                ))}
                            </tr>
                        ))
                    )}
                </tbody>
            </table>
        </section>
    );
}
