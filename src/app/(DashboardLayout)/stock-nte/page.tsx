import type { Metadata } from 'next';
import { Suspense } from 'react';
import BreadcrumbComp from '@/app/(DashboardLayout)/layout/shared/breadcrumb/BreadcrumbComp';
import { LoadingSkeleton } from '@/app/components/shared/LoadingSkeleton';
import { Card } from '@/components/ui/card';
import { StaggerContainer } from '@/components/ui/motion/stagger-container';
import { StaggerItem } from '@/components/ui/motion/stagger-item';
import { getPageSessionUser } from '@/lib/auth-server';
import type { NteScopeBucket, NteTabKey, NteViewMode } from '@/lib/nte-stock-presentation';
import { resolveNteWarehouseAccess } from '@/lib/nte-stock-scope';
import { createEmptyOverview } from '@/lib/repositories/nte-stock.repository';
import {
    getNteStockModelsAction,
    getNteStockOverviewAction,
    getNteStockSerialsAction,
} from '../_actions/nte-stock-actions';
import { StockNteDashboardClient } from './_components/StockNteDashboardClient';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
    title: 'Stock NTE',
    description: 'Monitoring stok perangkat NTE/ONT TIF & TELKOM terintegrasi SCMT',
};

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function parseTab(raw: unknown): NteTabKey {
    return raw === 'telkom' ? 'telkom' : 'tif';
}

function parseScope(raw: unknown): NteScopeBucket {
    if (raw === 'technician' || raw === 'installed' || raw === 'all') {
        return raw;
    }
    return 'warehouse';
}

function parseView(raw: unknown): NteViewMode {
    return raw === 'serials' ? 'serials' : 'summary';
}

export default async function StockNtePage({ searchParams }: { searchParams: SearchParams }) {
    const [user, params] = await Promise.all([getPageSessionUser(), searchParams]);

    const initialTab = parseTab(params.tab);
    const initialScope = parseScope(params.scope);
    const initialView = parseView(params.view);

    const access = resolveNteWarehouseAccess(user);
    const emptyPage = { rows: [], total: 0, page: 1, pageSize: 20, totalPages: 1 };

    const [overviewRes, modelsRes, serialsRes] =
        access.kind === 'none'
            ? [
                  {
                      success: true as const,
                      hasAccess: false,
                      data: createEmptyOverview(initialTab, initialScope),
                  },
                  { success: true as const, data: emptyPage },
                  { success: true as const, data: emptyPage },
              ]
            : await Promise.all([
                  getNteStockOverviewAction({
                      tab: initialTab,
                      scope: initialScope,
                  }),
                  initialView === 'summary'
                      ? getNteStockModelsAction({
                            tab: initialTab,
                            scope: initialScope,
                            page: 1,
                            pageSize: 20,
                        })
                      : Promise.resolve({ success: true as const, data: emptyPage }),
                  initialView === 'serials'
                      ? getNteStockSerialsAction({
                            tab: initialTab,
                            scope: initialScope,
                            page: 1,
                            pageSize: 20,
                        })
                      : Promise.resolve({ success: true as const, data: emptyPage }),
              ]);

    return (
        <StaggerContainer className="flex flex-col flex-1 w-full min-w-0 max-w-full h-full min-h-0">
            <StaggerItem className="shrink-0 w-full min-w-0">
                <BreadcrumbComp
                    title="Stock NTE"
                    items={[{ to: '/', title: 'Home' }, { title: 'Stock NTE' }]}
                />
            </StaggerItem>
            <StaggerItem className="flex flex-col flex-1 min-h-0 w-full min-w-0 max-w-full">
                {overviewRes.success ? (
                    overviewRes.hasAccess ? (
                        <Suspense fallback={<LoadingSkeleton rows={6} columns={5} />}>
                            <StockNteDashboardClient
                                initialTab={initialTab}
                                initialScope={initialScope}
                                initialView={initialView}
                                initialOverview={overviewRes.data}
                                initialModels={modelsRes.success ? modelsRes.data : emptyPage}
                                initialSerials={serialsRes.success ? serialsRes.data : emptyPage}
                            />
                        </Suspense>
                    ) : (
                        <Card
                            className="p-8 text-center text-sm text-muted-foreground"
                            role="status"
                        >
                            Anda belum memiliki akses cakupan gudang untuk melihat data Stock NTE.
                        </Card>
                    )
                ) : (
                    <Card className="p-6 text-sm text-destructive" role="alert">
                        {overviewRes.error}
                    </Card>
                )}
            </StaggerItem>
        </StaggerContainer>
    );
}
