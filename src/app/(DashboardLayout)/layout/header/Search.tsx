'use client';
import { Icon } from '@iconify/react';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';

import { Input } from '@/components/ui/input';
import SidebarContent, { type ChildItem, type MenuItem } from '../sidebar/sidebaritems';

interface SearchResult {
    name: string;
    url: string;
    path: string | undefined;
    icon?: string;
}

// 🔍 Recursive search through menu (pure function, no deps on component state)
function searchItems(items: (MenuItem | ChildItem)[], q: string, parentPath = ''): SearchResult[] {
    let results: SearchResult[] = [];

    items.forEach((item) => {
        const currentPath = parentPath ? `${parentPath} → ${item.name}` : item.name;

        // If match found
        if (item.name?.toLowerCase().includes(q.toLowerCase()) && item.url) {
            results.push({
                name: item.name,
                url: item.url,
                path: currentPath,
                icon: item.icon,
            });
        }

        // Search deeper children
        if (item.children) {
            results = [...results, ...searchItems(item.children, q, currentPath)];
        }
    });

    return results;
}

function Search() {
    const [query, setQuery] = useState('');
    const inputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        const handleGlobalKey = (e: KeyboardEvent) => {
            if (
                e.key === '/' &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.altKey &&
                !(e.target instanceof HTMLInputElement) &&
                !(e.target instanceof HTMLTextAreaElement) &&
                !(e.target as HTMLElement | null)?.isContentEditable
            ) {
                e.preventDefault();
                inputRef.current?.focus();
            }
        };
        window.addEventListener('keydown', handleGlobalKey);
        return () => window.removeEventListener('keydown', handleGlobalKey);
    }, []);

    // Memoize filtered results
    const results = useMemo(() => {
        if (!query.trim()) return [];
        return searchItems(SidebarContent, query);
    }, [query]);

    const handleClear = () => {
        setQuery('');
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Escape' && query) {
            e.preventDefault();
            e.stopPropagation();
            setQuery('');
            inputRef.current?.blur();
        }
    };

    return (
        <div className="relative w-full">
            <div className="flex items-center relative lg:w-xs mx-auto">
                <Icon
                    icon="solar:magnifer-linear"
                    width="16"
                    height="16"
                    className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none"
                />

                <Input
                    ref={inputRef}
                    aria-label="Cari menu atau transaksi"
                    placeholder="Cari menu atau transaksi..."
                    className="h-9 rounded-lg bg-muted/50 border-border/80 pl-9 pr-9 text-sm focus:bg-background"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={handleKeyDown}
                />

                {query ? (
                    <button
                        type="button"
                        aria-label="Hapus pencarian (Esc)"
                        title="Hapus pencarian (Esc)"
                        onClick={handleClear}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer transition-colors p-0.5 rounded-full"
                    >
                        <Icon icon="solar:close-circle-linear" width="16" height="16" />
                    </button>
                ) : (
                    <span
                        aria-hidden="true"
                        className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 hidden lg:inline-flex h-5 items-center rounded border border-border bg-background px-1.5 font-mono text-[10px] font-medium text-muted-foreground"
                    >
                        /
                    </span>
                )}
            </div>
            <div
                className={`absolute w-full bg-popover rounded-lg top-10.5 z-20 start-0 shadow-lg border border-border ${
                    query ? 'block' : 'hidden'
                }`}
            >
                <div className="max-h-72 overflow-y-auto p-1.5 [scrollbar-width:thin]">
                    {results.length > 0 ? (
                        results.map((item, i) => (
                            <Link
                                key={item.url || i}
                                href={item.url}
                                onClick={() => setQuery('')}
                                className="px-2.5 py-2 flex items-center gap-2.5 text-sm font-medium rounded-md hover:bg-muted transition-colors w-full"
                            >
                                <Icon
                                    icon="solar:square-bottom-down-linear"
                                    width={17}
                                    height={17}
                                    className="text-muted-foreground shrink-0"
                                />
                                <div className="min-w-0 flex-1">
                                    <div className="text-sm font-medium text-foreground truncate">
                                        {item.name}
                                    </div>
                                    <span className="text-[11px] block truncate text-muted-foreground">
                                        {item.path}
                                    </span>
                                </div>
                            </Link>
                        ))
                    ) : query.trim() ? (
                        <p className="py-3 text-center text-sm text-muted-foreground" role="status">
                            Tidak ada halaman yang cocok.
                        </p>
                    ) : null}
                </div>
            </div>
        </div>
    );
}

export default Search;
