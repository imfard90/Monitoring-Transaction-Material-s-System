'use client';

import Image from 'next/image';
import Link from 'next/link';
import { Card } from '@/components/ui/card';

interface BreadcrumbItem {
    title: string;
    to?: string;
}

interface BreadCrumbType {
    title: string;
    items?: BreadcrumbItem[];
}

const NON_NAVIGABLE_PATHS = new Set(['/reference', '/apps', '/form', '/management', '#', '']);

function isNavigable(to?: string): boolean {
    if (!to) return false;
    const cleanPath = to.split('?')[0].trim();
    return !NON_NAVIGABLE_PATHS.has(cleanPath);
}

const BreadcrumbComp = ({ items = [], title }: BreadCrumbType) => {
    return (
        <Card className="mb-6 px-4 py-4 bg-lightsecondary overflow-hidden rounded-md border-none shadow-none relative w-full min-w-0 max-w-full motion-reduce:transition-none">
            <div className="grid grid-cols-12 gap-6 items-center w-full min-w-0">
                <div className="col-span-10 min-w-0">
                    <h4 className="font-semibold text-xl mb-3 truncate">{title}</h4>

                    <ol
                        className="flex items-center whitespace-nowrap overflow-x-auto"
                        aria-label="Breadcrumb"
                    >
                        {items.map((item, index) => {
                            const isLast = index === items.length - 1;
                            const canNavigate = Boolean(item.to && !isLast && isNavigable(item.to));

                            return (
                                <li key={item.title || index} className="flex items-center">
                                    {canNavigate && item.to ? (
                                        <Link
                                            href={item.to}
                                            className="text-sm text-muted-foreground leading-none hover:text-foreground hover:underline"
                                        >
                                            {item.title}
                                        </Link>
                                    ) : (
                                        <span
                                            className="text-sm text-muted-foreground leading-none"
                                            aria-current={isLast ? 'page' : undefined}
                                        >
                                            {item.title}
                                        </span>
                                    )}

                                    {!isLast && (
                                        <span className="mx-2.5 h-1 w-1 rounded-full bg-muted-foreground" />
                                    )}
                                </li>
                            );
                        })}
                    </ol>
                </div>

                <div className="col-span-2 flex justify-center -mb-7 max-h-30 max-w-35">
                    <div className="hidden sm:block absolute right-7 bottom-0">
                        <Image
                            src="/images/dashboard/customer-support-img.png"
                            alt=""
                            width={145}
                            height={95}
                            sizes="145px"
                            style={{ width: '145px', height: 'auto' }}
                            className="object-contain"
                        />
                    </div>
                </div>
            </div>
        </Card>
    );
};

export default BreadcrumbComp;
