import { NextResponse } from 'next/server';
import { getSessionUser } from '@/lib/auth-server';
import { canAccessManagement } from '@/lib/policies';
import {
    hasValidInternalHealthToken,
    isDirectLoopbackRequest,
    resolveRequestHeaders,
} from '@/lib/security/internal-request';
import { getWorkerBrowserSnapshot } from '@/lib/workers/worker-client';

export const dynamic = 'force-dynamic';

/**
 * GET /api/internal/lensa-browser
 *
 * Read-only health snapshot of the singleton Chromium browser used for Lensa
 * scraping. Restricted to internal loopback callers, valid `INTERNAL_HEALTH_TOKEN`
 * holders, or authenticated management users.
 */
export async function GET(request?: Request) {
    const reqHeaders = await resolveRequestHeaders(request);
    let authorized =
        hasValidInternalHealthToken(reqHeaders) || isDirectLoopbackRequest(reqHeaders);

    if (!authorized) {
        const user = await getSessionUser().catch(() => null);
        authorized = Boolean(user && canAccessManagement(user));
    }

    if (!authorized) {
        return NextResponse.json(
            { error: 'Forbidden' },
            {
                status: 403,
                headers: {
                    'Cache-Control': 'no-store',
                },
            }
        );
    }

    const snapshot = await getWorkerBrowserSnapshot();

    return NextResponse.json(
        {
            state: snapshot ? (snapshot.connected ? 'alive' : 'down') : 'idle',
            pid: snapshot?.pid ?? null,
            contexts: snapshot?.contexts ?? 0,
            updatedAt: snapshot?.updatedAt ?? null,
        },
        {
            headers: {
                'Cache-Control': 'no-store',
            },
        }
    );
}
