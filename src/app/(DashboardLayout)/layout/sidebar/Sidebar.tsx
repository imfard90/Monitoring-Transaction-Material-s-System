'use client';

import { Icon } from '@iconify/react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useAuthPermissions } from '@/components/auth/SessionPermissionProvider';
import { cn } from '@/lib/utils';
import FullLogo from '../shared/logo/FullLogo';
import { SidebarWarehouseChampion } from './SidebarWarehouseChampion';
import SidebarContent from './sidebaritems';

interface SidebarItemType {
    heading?: string;
    id?: number | string;
    name?: string;
    title?: string;
    icon?: string;
    iconActive?: string;
    url?: string;
    children?: SidebarItemType[];
    disabled?: boolean;
    isPro?: boolean;
    requiredPermission?: string | string[];
}

const renderSidebarItems = (
    items: SidebarItemType[],
    currentPath: string,
    onClose?: () => void,
    isSubItem: boolean = false
) => {
    return items.map((item, index) => {
        const isSelected =
            item.url === '/'
                ? currentPath === '/'
                : currentPath === item.url ||
                  (item.url ? currentPath.startsWith(`${item.url}/`) : false);

        const activeIconName = item.iconActive || item.icon;
        const iconName = isSelected ? activeIconName : item.icon;

        const iconElement = iconName ? (
            <Icon
                icon={iconName}
                height={18}
                width={18}
                className={cn(
                    'shrink-0 transition-colors duration-150',
                    isSelected
                        ? 'text-primary dark:text-blue-400'
                        : 'text-muted-foreground group-hover:text-foreground'
                )}
            />
        ) : (
            <Icon
                icon="ri:checkbox-blank-circle-line"
                height={8}
                width={8}
                className="shrink-0 text-muted-foreground/60"
            />
        );

        const linkTarget = item.url?.startsWith('https') ? '_blank' : '_self';

        return (
            <Link
                key={item.id || index}
                href={item.url || '#'}
                target={linkTarget}
                aria-current={isSelected ? 'page' : undefined}
                aria-disabled={item.disabled || undefined}
                onClick={(event) => {
                    if (item.disabled) {
                        event.preventDefault();
                        return;
                    }
                    onClose?.();
                }}
                className={cn(
                    'group relative flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-primary/60',
                    isSubItem ? 'pl-8 text-xs' : '',
                    isSelected
                        ? 'bg-primary/10 text-primary font-semibold dark:bg-primary/20 dark:text-blue-300'
                        : 'text-muted-foreground hover:text-foreground hover:bg-muted/60',
                    item.disabled ? 'pointer-events-none opacity-50' : ''
                )}
            >
                {isSelected && (
                    <span
                        className="absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-full bg-primary dark:bg-blue-400"
                        aria-hidden="true"
                    />
                )}
                {iconElement}
                <span className="truncate flex-1 tracking-tight">{item.title || item.name}</span>
                {item.isPro && (
                    <span className="rounded bg-secondary/10 text-blue-700 dark:text-blue-400 border border-secondary/20 px-1.5 py-0.5 text-xs font-bold uppercase tracking-wider">
                        Pro
                    </span>
                )}
            </Link>
        );
    });
};

const SidebarSection = ({
    section,
    pathname,
    onClose,
}: {
    section: SidebarItemType;
    pathname: string;
    onClose?: () => void;
}) => {
    const isActive = Boolean(
        section.children?.some((child) => {
            if (!child.url) return false;
            if (child.url === '/') return pathname === '/';
            return pathname === child.url || pathname.startsWith(`${child.url}/`);
        })
    );

    const [isExpanded, setIsExpanded] = useState(isActive);

    useEffect(() => {
        if (isActive) {
            setIsExpanded(true);
        }
    }, [isActive]);

    return (
        <div className="mb-3 pb-3 border-b border-border/50 last:border-b-0 last:mb-0 last:pb-0">
            {section.heading && (
                <button
                    type="button"
                    onClick={() => setIsExpanded((prev) => !prev)}
                    className="w-full px-2.5 py-1.5 flex items-center justify-between text-left group cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary rounded-md transition-colors hover:bg-muted/40"
                    aria-expanded={isExpanded}
                >
                    <span
                        className={cn(
                            'text-xs font-semibold uppercase tracking-wider transition-colors',
                            isActive
                                ? 'text-primary dark:text-blue-400'
                                : 'text-muted-foreground group-hover:text-foreground'
                        )}
                    >
                        {section.heading}
                    </span>
                    <Icon
                        icon="solar:alt-arrow-down-linear"
                        width={12}
                        height={12}
                        className={cn(
                            'text-muted-foreground transition-transform duration-150',
                            isExpanded ? 'rotate-180 text-foreground' : 'rotate-0'
                        )}
                        aria-hidden="true"
                    />
                </button>
            )}

            {isExpanded && (
                <div className="space-y-0.5 pt-1">
                    {renderSidebarItems(section.children || [], pathname, onClose)}
                </div>
            )}
        </div>
    );
};

const SidebarLayout = ({
    onClose,
    isMobile = false,
}: {
    onClose?: () => void;
    isMobile?: boolean;
}) => {
    const pathname = usePathname();
    const { can, isSuperUser } = useAuthPermissions();

    const hasMenuAccess = (required?: string | string[]) => {
        if (isSuperUser || !required) return true;
        if (Array.isArray(required)) {
            return required.some((perm) => can(perm));
        }
        return can(required);
    };

    // Filter sidebar content based on RBAC permissions
    const filteredSidebarContent = SidebarContent.map((section) => {
        const filteredChildren = section.children?.filter((child) =>
            hasMenuAccess(child.requiredPermission)
        );
        return { ...section, children: filteredChildren };
    }).filter((section) => !section.heading || (section.children && section.children.length > 0));

    return (
        <aside
            aria-label="Navigasi sidebar"
            className={cn(
                'flex flex-col select-none overflow-hidden transition-colors duration-200',
                isMobile
                    ? 'h-full w-full bg-card dark:bg-card text-card-foreground'
                    : 'fixed left-0 top-0 z-10 h-[100dvh] w-67.5 border-r border-border bg-card dark:bg-card text-card-foreground shadow-xs'
            )}
        >
            <div className="flex flex-col h-full w-full justify-between">
                {/* Brand Logo Header - Aligned with main navbar height */}
                <div className="h-16 px-6 flex items-center brand-logo shrink-0 border-b border-border/50">
                    <Link
                        href="/"
                        onClick={onClose}
                        className="flex items-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    >
                        <FullLogo />
                    </Link>
                </div>

                {/* Sidebar Navigation Items */}
                <div className="flex-1 min-h-0 overflow-hidden">
                    <div className="h-full overflow-y-auto [scrollbar-width:thin]">
                        <nav aria-label="Menu navigasi" className="px-3.5 py-3">
                            {filteredSidebarContent.map((section, index) => (
                                <SidebarSection
                                    key={section.heading || index}
                                    section={section}
                                    pathname={pathname}
                                    onClose={onClose}
                                />
                            ))}
                        </nav>
                    </div>
                </div>

                {/* Compact Warehouse Champion Launcher */}
                <div className="shrink-0 p-3 border-t border-border/70 bg-card">
                    <SidebarWarehouseChampion />
                </div>
            </div>
        </aside>
    );
};

export default SidebarLayout;
