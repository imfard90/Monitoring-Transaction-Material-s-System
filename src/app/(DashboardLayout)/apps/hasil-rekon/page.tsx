export const dynamic = 'force-dynamic';

import type { Metadata } from 'next';
import { parsePaginationParams } from '@/lib/utils/pagination';
import BreadcrumbComp from '../../layout/shared/breadcrumb/BreadcrumbComp';
import { getHasilRekonFilterOptions, getHasilRekonPaginated } from './_actions/rekon-actions';
import HasilRekonClient from './_components/HasilRekonClient';

export const metadata: Metadata = {
    title: 'Hasil Rekonsiliasi | MTMS',
    description: 'Monitoring hasil rekonsiliasi material',
};

const BCrumb = [
    {
        to: '/',
        title: 'Home',
    },
    {
        title: 'Apps',
    },
    {
        title: 'Hasil Rekon',
    },
];

interface SearchParams {
    page?: string;
    pageSize?: string;
    search?: string;
    warehouse?: string;
    type?: string;
    material?: string;
    startDate?: string;
    endDate?: string;
}

export default async function HasilRekonPage({
    searchParams,
}: {
    searchParams: Promise<SearchParams>;
}) {
    const params = await searchParams;
    const { page, pageSize } = parsePaginationParams(params.page, params.pageSize);
    const search = params.search ?? '';
    const warehouse = params.warehouse ?? 'all';
    const type = params.type ?? 'all';
    const material = params.material ?? 'all';
    const startDate = params.startDate;
    const endDate = params.endDate;

    const [result, filterOptions] = await Promise.all([
        getHasilRekonPaginated({
            page,
            pageSize,
            search,
            warehouse,
            type,
            material,
            startDate,
            endDate,
        }),
        getHasilRekonFilterOptions(),
    ]);

    return (
        <div className="flex flex-col flex-1 w-full min-w-0 max-w-full md:h-full md:min-h-0">
            <div className="shrink-0 w-full min-w-0">
                <BreadcrumbComp title="Hasil Rekon" items={BCrumb} />
            </div>
            <HasilRekonClient
                initialData={result.success ? result.data.items : []}
                pagination={
                    result.success
                        ? {
                              total: result.data.total,
                              page: result.data.page,
                              pageSize: result.data.pageSize,
                              totalPages: result.data.totalPages,
                          }
                        : undefined
                }
                filterOptions={filterOptions}
                initialFilters={{
                    search,
                    warehouse,
                    type,
                    material,
                    startDate,
                    endDate,
                }}
            />
        </div>
    );
}
