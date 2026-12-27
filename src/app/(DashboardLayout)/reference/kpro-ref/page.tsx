import BreadcrumbComp from '@/app/(DashboardLayout)/layout/shared/breadcrumb/BreadcrumbComp';
import { getPageSessionUser } from '@/lib/auth-server';
import { actionLogger } from '@/lib/logger';
import { parsePaginationParams } from '@/lib/utils/pagination';
import KproRefClient from './_components/KproRefClient';
import { fetchKproRefData, type PaginatedKproRefResult } from './_lib/kpro-ref-data';

export const dynamic = 'force-dynamic';
export const metadata = {
    title: 'K-Pro Ref | MTMS',
    description: 'Data referensi K-Pro Fulfillment Endstate',
};

const BCrumb = [
    {
        to: '/',
        title: 'Home',
    },
    {
        title: 'Reference',
    },
    {
        title: 'K-Pro Ref',
    },
];

interface SearchParams {
    page?: string;
    pageSize?: string;
    datel?: string;
    search?: string;
}

export default async function KproRefPage({
    searchParams,
}: {
    searchParams: Promise<SearchParams>;
}) {
    // 1. Otorisasi page level
    await getPageSessionUser();

    // 2. Baca parameter URL
    const params = await searchParams;
    const { page, pageSize } = parsePaginationParams(params.page, params.pageSize);
    const datel = params.datel ?? 'all';
    const search = params.search ?? '';

    // 3. Ambil data list referensi K-Pro langsung tanpa memanggil getSessionUser() dua kali
    let data: PaginatedKproRefResult | null = null;
    let errorMessage: string | undefined;

    try {
        data = await fetchKproRefData({
            page,
            pageSize,
            datelFilter: datel,
            search,
        });
    } catch (err) {
        actionLogger.error(
            'Failed to load K-PRO ref page data',
            err instanceof Error ? err : new Error(String(err))
        );
        errorMessage = err instanceof Error ? err.message : 'Gagal memuat data referensi K-PRO';
    }

    return (
        <div className="flex flex-col flex-1 w-full min-w-0 max-w-full gap-4 sm:gap-6">
            <div className="shrink-0 w-full min-w-0">
                <BreadcrumbComp title="K-Pro Ref" items={BCrumb} />
            </div>

            <KproRefClient
                initialData={data?.items ?? []}
                pagination={
                    data
                        ? {
                              total: data.total,
                              page: data.page,
                              pageSize: data.pageSize,
                              totalPages: data.totalPages,
                          }
                        : undefined
                }
                error={errorMessage}
                currentDatel={datel}
                currentSearch={search}
                datelOptions={data?.datelOptions ?? []}
                lastUpdate={data?.lastUpdate ?? null}
            />
        </div>
    );
}
