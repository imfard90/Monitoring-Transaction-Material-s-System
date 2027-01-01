import type { Metadata } from 'next';
import BreadcrumbComp from '@/app/(DashboardLayout)/layout/shared/breadcrumb/BreadcrumbComp';
import { AccessDeniedState } from '@/components/auth/AccessDeniedState';
import { getPageSessionUser } from '@/lib/auth-server';
import { hasPermission } from '@/lib/policies';
import { getTechniciansWithIntechSaps } from './_actions/rekon-actions';
import RekonIntechForm from './_components/RekonIntechForm';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
    title: 'Rekon Intech | MTMS',
    description: 'Rekonsiliasi transaksi Intech',
};

const BCrumb = [
    {
        to: '/',
        title: 'Home',
    },
    {
        title: 'Form',
    },
    {
        title: 'Rekon Intech',
    },
];

export default async function RekonIntechPage() {
    const session = await getPageSessionUser();
    if (!hasPermission(session, 'rekon_intech:create')) {
        return (
            <AccessDeniedState description="Menu Rekon Intech dibatasi melalui Manajemen RBAC. Hubungi SuperUser atau Admin untuk memberikan izin rekon_intech:create pada role Anda." />
        );
    }

    const techRes = await getTechniciansWithIntechSaps();

    return (
        <div className="flex flex-col flex-1 w-full min-w-0 max-w-full">
            <div className="shrink-0 w-full min-w-0">
                <BreadcrumbComp title="Rekon Intech" items={BCrumb} />
            </div>
            <RekonIntechForm initialTechnicians={techRes.success ? techRes.data : undefined} />
        </div>
    );
}
