'use client';

import { ChevronRight } from 'lucide-react';
import Link from 'next/link';

interface BreadcrumbItem {
    title: string;
    to?: string;
}

interface BreadCrumbType {
    title: string;
    items?: BreadcrumbItem[];
    description?: string;
    actions?: React.ReactNode;
}

const NON_NAVIGABLE_PATHS = new Set(['/reference', '/apps', '/form', '/management', '#', '']);

function isNavigable(to?: string): boolean {
    if (!to) return false;
    const cleanPath = to.split('?')[0].trim();
    return !NON_NAVIGABLE_PATHS.has(cleanPath);
}

const BreadcrumbComp = ({ items = [], title, description, actions }: BreadCrumbType) => {
    return (
        <header className="mb-3.5 pb-2.5 border-b border-border/70 flex flex-col sm:flex-row sm:items-end justify-between gap-2.5 w-full min-w-0 max-w-full">
            <div className="min-w-0 space-y-1">
                {items.length > 0 && (
                    <nav aria-label="Breadcrumb">
                        <ol className="flex items-center gap-1 text-xs text-muted-foreground whitespace-nowrap overflow-x-auto">
                            {items.map((item, index) => {
                                const isLast = index === items.length - 1;
                                const canNavigate = Boolean(
                                    item.to && !isLast && isNavigable(item.to)
                                );

                                return (
                                    <li
                                        key={item.title || index}
                                        className="inline-flex items-center gap-1"
                                    >
                                        {canNavigate && item.to ? (
                                            <Link
                                                href={item.to}
                                                className="hover:text-foreground transition-colors"
                                            >
                                                {item.title}
                                            </Link>
                                        ) : (
                                            <span
                                                className={
                                                    isLast
                                                        ? 'font-medium text-foreground/80'
                                                        : undefined
                                                }
                                                aria-current={isLast ? 'page' : undefined}
                                            >
                                                {item.title}
                                            </span>
                                        )}

                                        {!isLast && (
                                            <ChevronRight
                                                className="h-3.5 w-3.5 text-muted-foreground/60 shrink-0"
                                                aria-hidden="true"
                                            />
                                        )}
                                    </li>
                                );
                            })}
                        </ol>
                    </nav>
                )}

                <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground truncate">
                    {title}
                </h1>
                {description && (
                    <p className="text-xs sm:text-sm text-muted-foreground">{description}</p>
                )}
            </div>

            {actions && <div className="shrink-0 flex items-center gap-2">{actions}</div>}
        </header>
    );
};

export default BreadcrumbComp;
