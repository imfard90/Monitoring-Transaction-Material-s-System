import type { Metadata } from 'next';
import BreadcrumbComp from '@/app/(DashboardLayout)/layout/shared/breadcrumb/BreadcrumbComp';
import { Footer } from '@/app/components/dashboard/Footer';
import { getPageSessionUser } from '@/lib/auth-server';
import { getTechniciansWithIntechSaps } from './_actions/rekon-lensa-actions';
import RekonLensaForm from './_components/RekonLensaForm';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
    title: 'Rekon Lensa | MTMS',
    description: 'Rekonsiliasi Lensa',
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
        title: 'Rekon Lensa',
    },
];

export default async function RekonLensaPage() {
    await getPageSessionUser();
    const techRes = await getTechniciansWithIntechSaps();

    return (
        <div className="flex flex-col flex-1 w-full min-w-0 max-w-full gap-6">
            <div className="shrink-0 w-full min-w-0">
                <BreadcrumbComp title="Rekon Lensa" items={BCrumb} />
            </div>
            <RekonLensaForm initialTechnicians={techRes.success ? techRes.data : undefined} />
            <Footer />
        </div>
    );
}
