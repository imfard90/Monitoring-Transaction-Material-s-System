import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGoogleSheetsAuth } from '@/lib/google_ecosystem/google-sheets-api';
import {
    runOutDetailsWithWinFallback,
    runWoDetailsWithWinFallback,
} from '@/lib/lensa-scraper/lensa-win-bridge';

const { dispatchMock, failbackMock, mockGetLensaSessionCookies } = vi.hoisted(() => ({
    dispatchMock: vi.fn(),
    failbackMock: vi.fn(async ({ winFn }: { winFn: () => Promise<{ result: unknown }> }) => {
        const res = await winFn();
        return res.result;
    }),
    mockGetLensaSessionCookies: vi.fn().mockResolvedValue([]),
}));

vi.mock('@/lib/workers/win-sync-bridge-client', () => ({
    dispatchWinSyncJob: dispatchMock,
    executeWithWinSyncFailback: failbackMock,
    WinSyncBridgeError: class extends Error {},
}));

vi.mock('@/lib/lensa-scraper/lensa-browser', () => ({
    clearCachedLensaCookies: vi.fn(),
    ensureLensaSessionCookies: mockGetLensaSessionCookies,
    mergeRefreshedLensaCookies: vi.fn(),
    saveCachedLensaCookies: vi.fn(),
}));

vi.mock('@/lib/lensa-scraper/lensa-auth-guard', () => ({
    isLensaAccountLockedError: vi.fn(() => false),
    isLensaAuthError: vi.fn(() => false),
}));

vi.mock('@/lib/redis', () => ({
    redis: {
        get: vi.fn(),
        set: vi.fn(),
        del: vi.fn(),
        incr: vi.fn(),
        expire: vi.fn(),
    },
}));

vi.mock('@/lib/db/db', () => ({
    pool: { query: vi.fn(), connect: vi.fn(), on: vi.fn(), end: vi.fn() },
    db: {},
}));

describe('Production Log Fixes Regression', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv('LENSA_USERNAME', '20950080');
        vi.stubEnv('LENSA_PASSWORD', 'dummy-pass');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('converts UUID header IDs into finite integer targets for Out-Details & WO-Details Windows Hub', async () => {
        dispatchMock.mockResolvedValue({
            ok: true,
            data: { details: [], usedUsername: '20950080' },
            metrics: { itemsExtracted: 0, pagesFetched: 0, bytesDownloaded: 0, durationMs: 1 },
        });

        await runOutDetailsWithWinFallback(
            {
                headersToScrape: [
                    { id: 'a9d2db00-a18f-4322-b0ce-924a64973b17', reservation_id: 'RES-001' },
                    { id: '42', reservation_id: 'RES-002' },
                ],
            },
            vi.fn()
        );

        expect(dispatchMock).toHaveBeenCalledTimes(1);
        const outPayload = dispatchMock.mock.calls[0]?.[0]?.payload as {
            mode: string;
            targets: Array<{ id: unknown; reservationId: string }>;
        };
        expect(outPayload.mode).toBe('details');
        expect(outPayload.targets).toEqual([
            { id: 1, reservationId: 'RES-001' },
            { id: 42, reservationId: 'RES-002' },
        ]);

        await runWoDetailsWithWinFallback(
            {
                headersToSync: [
                    { id: 'uuid-wo-1', pemakaian_id: 'PMK-001', type: 'psb' },
                    { id: 99, pemakaian_id: 'PMK-002' },
                ],
            },
            vi.fn()
        );

        const woPayload = dispatchMock.mock.calls[1]?.[0]?.payload as {
            mode: string;
            targets: Array<{ id: unknown; pemakaianId: string; type: string }>;
        };
        expect(woPayload.mode).toBe('details');
        expect(woPayload.targets).toEqual([
            { id: 1, pemakaianId: 'PMK-001', type: 'psb' },
            { id: 99, pemakaianId: 'PMK-002', type: 'assurance' },
        ]);
    });

    it('creates GoogleSheetsAuth without triggering deprecated keyFile console.warn', () => {
        const tmpFile = path.join(os.tmpdir(), `mtms-sa-test-${process.pid}.json`);
        fs.writeFileSync(tmpFile, JSON.stringify({ type: 'service_account' }), 'utf8');
        vi.stubEnv('GOOGLE_APPLICATION_CREDENTIALS', tmpFile);
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const authClient = createGoogleSheetsAuth([
                'https://www.googleapis.com/auth/spreadsheets.readonly',
            ]);
            expect(authClient).toBeDefined();
            expect(warnSpy).not.toHaveBeenCalled();
        } finally {
            warnSpy.mockRestore();
            fs.rmSync(tmpFile, { force: true });
        }
    });

    it('configures Better Auth client IP headers and trusted proxies for Cloudflare + Caddy', async () => {
        const { auth } = await import('@/lib/auth');

        expect(auth.options.advanced?.ipAddress).toEqual({
            ipAddressHeaders: ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip'],
            trustedProxies: ['127.0.0.1/32', '::1/128'],
        });
    });
});
