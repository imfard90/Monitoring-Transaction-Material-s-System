import { cva, type VariantProps } from 'class-variance-authority';
import type * as React from 'react';

import { cn } from '@/lib/utils';

const badgeVariants = cva(
    'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 motion-reduce:transition-none',
    {
        variants: {
            variant: {
                default: 'border-transparent text-white bg-primary',
                primary: 'border-transparent text-white bg-primary',
                secondary: 'border-transparent bg-blue-700 text-white dark:bg-secondary',
                success: 'border-transparent bg-success text-white dark:text-slate-950',
                warning: 'border-transparent bg-warning text-white dark:text-slate-950',
                info: 'border-transparent bg-info text-white dark:text-slate-950',
                error: 'border-transparent bg-error text-white dark:text-slate-950',
                outline: 'border-primary text-primary dark:border-blue-400/60 dark:text-blue-400',
                outlineSecondary:
                    'border-blue-700/50 text-blue-700 dark:border-secondary dark:text-blue-400',
                outlineSuccess: 'border-success text-success',
                outlineWarning: 'border-warning text-warning',
                outlineError: 'border-error text-error',
                outlineInfo: 'border-info text-info',
                lightPrimary: 'bg-primary/10 text-primary dark:text-blue-400 border-primary/20',
                lightSecondary:
                    'bg-secondary/10 text-blue-700 border-secondary/25 dark:text-blue-400',
                lightSuccess: 'bg-success/10 text-success border-success/20',
                lightError: 'bg-error/10 text-error border-error/20',
                lightInfo: 'bg-info/10 text-info border-info/20',
                lightWarning: 'bg-warning/10 text-warning border-warning/20',
                destructive: 'border-transparent bg-destructive text-destructive-foreground',
                gray: 'border-transparent bg-muted text-foreground',
            },
        },
        defaultVariants: {
            variant: 'default',
        },
    }
);

export interface BadgeProps
    extends React.HTMLAttributes<HTMLDivElement>,
        VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
    return <div className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
