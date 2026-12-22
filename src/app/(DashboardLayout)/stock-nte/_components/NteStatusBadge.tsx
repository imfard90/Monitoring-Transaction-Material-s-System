'use client';

import { Badge } from '@/components/ui/badge';
import {
    getNteConditionMeta,
    getNteOwnerMeta,
    getNteStatusMeta,
} from '@/lib/nte-stock-presentation';
import { cn } from '@/lib/utils';

export function NteStatusBadge({
    status,
    className,
}: {
    status: string | null | undefined;
    className?: string;
}) {
    const meta = getNteStatusMeta(status);
    return (
        <Badge
            variant={meta.variant}
            className={cn('gap-1.5 font-semibold whitespace-nowrap', className)}
        >
            <span
                className={cn(
                    'h-1.5 w-1.5 rounded-full shrink-0',
                    meta.variant === 'lightSuccess' && 'bg-success',
                    meta.variant === 'lightPrimary' && 'bg-primary',
                    meta.variant === 'lightInfo' && 'bg-info',
                    meta.variant === 'lightWarning' && 'bg-warning',
                    meta.variant === 'lightError' && 'bg-destructive',
                    (meta.variant === 'gray' || meta.variant === 'outline') && 'bg-muted-foreground'
                )}
                aria-hidden="true"
            />
            {meta.label}
        </Badge>
    );
}

export function NteConditionBadge({
    condition,
    className,
}: {
    condition: string | null | undefined;
    className?: string;
}) {
    const meta = getNteConditionMeta(condition);
    return (
        <Badge variant={meta.variant} className={cn('text-[11px] whitespace-nowrap', className)}>
            {meta.label}
        </Badge>
    );
}

export function NteOwnerBadge({
    owner,
    className,
}: {
    owner: string | null | undefined;
    className?: string;
}) {
    const meta = getNteOwnerMeta(owner);
    return (
        <Badge
            variant={meta.variant}
            className={cn('text-[10.5px] font-bold tracking-wide whitespace-nowrap', className)}
        >
            {meta.label}
        </Badge>
    );
}

export function NteWarrantyBadge({ expiredAt }: { expiredAt: string | null | undefined }) {
    if (!expiredAt) {
        return <span className="text-xs text-muted-foreground">—</span>;
    }

    const parsed = new Date(expiredAt);
    if (Number.isNaN(parsed.getTime())) {
        return <span className="text-xs text-muted-foreground">—</span>;
    }

    const now = new Date();
    const isActive = parsed.getTime() >= now.getTime();
    const formatted = new Intl.DateTimeFormat('id-ID', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
    }).format(parsed);

    return (
        <Badge
            variant={isActive ? 'lightSuccess' : 'gray'}
            className="text-[11px] whitespace-nowrap font-normal"
            title={isActive ? `Garansi aktif hingga ${formatted}` : `Garansi berakhir ${formatted}`}
        >
            {isActive ? `Aktif s/d ${formatted}` : `Exp ${formatted}`}
        </Badge>
    );
}
