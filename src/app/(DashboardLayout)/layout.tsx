import {
    SessionPermissionProvider,
    type SessionPermissionState,
} from '@/components/auth/SessionPermissionProvider';
import { PresenceHeartbeat } from '@/components/PresenceHeartbeat';
import { FloatingSupportWidget } from '@/components/support/FloatingSupportWidget';
import { getPageSessionUser } from '@/lib/auth-server';
import Header from './layout/header/Header';
import Sidebar from './layout/sidebar/Sidebar';

export default async function Layout({
    children,
}: Readonly<{
    children: React.ReactNode;
}>) {
    const session = await getPageSessionUser();
    const permissionState: SessionPermissionState = {
        nik: session.nik,
        name: session.name ?? null,
        email: session.email ?? null,
        image: session.image ?? null,
        isSuperUser: session.isSuperUser,
        roleKey: session.roleKey,
        hierarchyLevel: session.hierarchyLevel,
        permissions: session.permissions,
        warehouseIds: session.warehouseIds,
        scopeBoundary: session.scopeBoundary,
    };

    return (
        <SessionPermissionProvider value={permissionState}>
            <div className="flex w-full h-[100dvh] overflow-hidden">
                <PresenceHeartbeat />
                {/* Premium UI/UX: skip-to-content link for keyboard & screen-reader users (SKILL §2.3). */}
                <nav aria-label="Navigasi akses cepat">
                    <a
                        href="#main-content"
                        className="fixed top-2 left-2 z-50 -translate-y-24 focus:translate-y-0 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-md transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                        Lewati ke konten utama
                    </a>
                </nav>
                <div className="page-wrapper flex flex-1 min-w-0 w-full max-w-full overflow-hidden">
                    {/* Header/sidebar */}
                    <div className="xl:block hidden shrink-0">
                        <Sidebar />
                    </div>
                    <div className="body-wrapper relative flex-1 min-w-0 w-full max-w-full bg-background flex flex-col h-[100dvh] overflow-hidden">
                        {/* Fixed watermark background using CSS light-dark() (Baseline 2026) */}
                        <div
                            aria-hidden="true"
                            className="pointer-events-none select-none absolute inset-0 z-0 overflow-hidden bg-watermark-branch transition-opacity duration-300"
                        />

                        {/* Top Header */}
                        <Header />
                        {/* Body Content */}
                        <main
                            id="main-content"
                            className="container mx-auto px-4 sm:px-6 lg:px-8 pt-6 lg:pt-8 pb-24 lg:pb-24 flex-1 flex flex-col overflow-y-auto overflow-x-hidden min-w-0 w-full max-w-full relative z-1"
                        >
                            {children}
                        </main>
                        <aside aria-label="Bantuan dan Dukungan MTMS">
                            <FloatingSupportWidget />
                        </aside>
                    </div>
                </div>
            </div>
        </SessionPermissionProvider>
    );
}
