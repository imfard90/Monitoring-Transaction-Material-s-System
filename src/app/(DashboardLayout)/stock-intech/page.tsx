import type { Metadata } from 'next';
import { getDashboardStockIntech } from '@/app/(DashboardLayout)/_actions/dashboard-actions';
import { StaggerContainer } from '@/components/ui/motion/stagger-container';
import { StaggerItem } from '@/components/ui/motion/stagger-item';
import { getPageSessionUser } from '@/lib/auth-server';
import { toWibDateString } from '@/lib/date-wib';
import {
    type StockIntechItem,
    StockIntechOverview,
} from '../../components/dashboard/StockIntechOverview';
import BreadcrumbComp from '../layout/shared/breadcrumb/BreadcrumbComp';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
    title: 'Stok Intech',
    description: 'Monitoring stok material integrasi teknisi',
};

const BCrumb = [
    {
        to: '/',
        title: 'Home',
    },
    {
        title: 'Stock Intech',
    },
];

export default async function StockIntechPage() {
    await getPageSessionUser();
    const stockRes = await getDashboardStockIntech();
    const initialData =
        stockRes.success && stockRes.data ? (stockRes.data as StockIntechItem[]) : undefined;
    const initialReferenceDate = toWibDateString(new Date()) ?? undefined;

    return (
        <StaggerContainer className="flex flex-col flex-1 w-full min-w-0 max-w-full h-full min-h-0">
            <StaggerItem className="shrink-0 w-full min-w-0">
                <BreadcrumbComp title="Stok Intech" items={BCrumb} />
            </StaggerItem>
            <StaggerItem className="flex flex-col flex-1 min-h-0 w-full min-w-0 max-w-full">
                <StockIntechOverview
                    initialData={initialData}
                    initialReferenceDate={initialReferenceDate}
                />
            </StaggerItem>
        </StaggerContainer>
    );
}
