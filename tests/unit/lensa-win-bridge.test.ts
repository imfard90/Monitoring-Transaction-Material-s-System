import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockEnsureLensaCookies = vi.fn();
const mockSaveCachedLensaCookies = vi.fn();
const mockClearCachedLensaCookies = vi.fn();

vi.mock('@/lib/redis', () => ({
    redis: {
        get: vi.fn(),
        set: vi.fn(),
        del: vi.fn(),
    },
}));

vi.mock('@/lib/warehouse-alias.server', () => ({
    getMasterWarehouseAliasNames: vi
        .fn()
        .mockResolvedValue(['SO Karangpilang', 'SO Karang Pilang', 'SO Gresik']),
}));

vi.mock('@/lib/workers/worker-client', () => ({
    WORKER_BROWSER_KEY: 'worker:lensa:browser',
    WORKER_BROWSER_TTL_SECONDS: 30,
}));

vi.mock('@/lib/lensa-scraper/lensa-browser', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/lensa-scraper/lensa-browser')>();
    return {
        ...actual,
        ensureLensaSessionCookies: (...args: unknown[]) => mockEnsureLensaCookies(...args),
        saveCachedLensaCookies: (...args: unknown[]) => mockSaveCachedLensaCookies(...args),
        clearCachedLensaCookies: (...args: unknown[]) => mockClearCachedLensaCookies(...args),
    };
});

import { LensaAuthError } from '@/lib/lensa-scraper/lensa-auth-guard';
import {
    runIntechBatchWithWinFallback,
    runWoDetailsWithWinFallback,
    runWoHeadersWithWinFallback,
} from '@/lib/lensa-scraper/lensa-win-bridge';
import type { RejectedWOLensaItem, WOLensaHeader } from '@/lib/lensa-scraper/lensa-wo-scraper';

describe('lensa-win-bridge', () => {
    beforeEach(() => {
        vi.stubEnv('WIN_SYNC_BRIDGE_URL', 'http://192.168.196.61:4081');
        vi.stubEnv('WIN_SYNC_BRIDGE_TOKEN', 'secret-token');
        vi.clearAllMocks();
        mockEnsureLensaCookies.mockResolvedValue([
            {
                name: 'ui_laravel_session',
                value: 'cookie-init',
                domain: 'lensa-inventory.telkomakses.co.id',
                path: '/',
            },
        ]);
        mockSaveCachedLensaCookies.mockResolvedValue(undefined);
        mockClearCachedLensaCookies.mockResolvedValue(undefined);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    it('sends MTMS cookies (no plaintext password), returns WO headers, and persists refreshed cookies', async () => {
        const winHeader: WOLensaHeader = {
            pemakaian_id: '100611036',
            gi_number: '490001234',
            nama_gudang: 'SO Gresik',
            nik_pemakai: '16050953',
            tanggal_update: '11/12/2026',
            formatted_date: '2026-12-11',
            type: 'assurance',
            wbs: null,
            wo_number: 'INC123456',
        };
        const rejItem: RejectedWOLensaItem = {
            pemakaian_id: '100611099',
            wo_number: 'INC999-REJECTED-1',
            nama_gudang: 'SO Gresik',
            nik_pemakai: '16050953',
        };

        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ ok: true, hostname: 'HP' }), { status: 200 })
            )
            .mockResolvedValueOnce(
                new Response(
                    JSON.stringify({
                        ok: true,
                        schemaVersion: 1,
                        jobId: 'lensa-wo-1',
                        worker: 'lensa',
                        task: 'wo',
                        failbackRecommended: false,
                        metrics: {
                            itemsExtracted: 1,
                            pagesFetched: 18,
                            bytesDownloaded: 42000,
                            durationMs: 1200,
                            concurrencyInitial: 12,
                            concurrencyPeak: 16,
                            concurrencyFinal: 16,
                            peakRssMb: 24.5,
                            errorsNonFatal: 0,
                        },
                        data: {
                            headers: [winHeader],
                            rejectedHeaders: [rejItem],
                            updatedCookies: [
                                { name: 'ui_laravel_session', value: 'cookie-refreshed' },
                            ],
                        },
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } }
                )
            );
        vi.stubGlobal('fetch', fetchMock);

        const rejectedOut: RejectedWOLensaItem[] = [];
        const fallbackFn = vi.fn();
        const headers = await runWoHeadersWithWinFallback(
            {
                existingPemakaianIds: [],
                customUsername: '20950080',
                customPassword: 'secret',
                rejectedResults: rejectedOut,
            },
            fallbackFn
        );

        expect(fallbackFn).not.toHaveBeenCalled();
        expect(headers).toEqual([winHeader]);
        expect(rejectedOut).toEqual([rejItem]);
        expect(mockEnsureLensaCookies).toHaveBeenCalledWith('20950080', 'secret');
        expect(mockSaveCachedLensaCookies).toHaveBeenCalledWith(
            '20950080',
            expect.arrayContaining([
                expect.objectContaining({
                    name: 'ui_laravel_session',
                    value: 'cookie-refreshed',
                }),
            ])
        );

        const runBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
        expect(runBody.payload.cookies).toHaveLength(1);
        expect(runBody.payload.password).toBeUndefined();
        expect(Array.isArray(runBody.payload.prefixes)).toBe(true);
        expect(runBody.payload.prefixes).toEqual(
            expect.arrayContaining(['INC', 'SC', 'PDA', 'LP', 'TIF', '1-1', 'AOb0', '801Mg'])
        );
    });

    it('normalizes WO details pemakaianId camelCase and refreshes cookies once when Windows reports LENSA_SESSION_EXPIRED', async () => {
        mockEnsureLensaCookies
            .mockResolvedValueOnce([{ name: 'ui_laravel_session', value: 'stale' }])
            .mockResolvedValueOnce([{ name: 'ui_laravel_session', value: 'fresh' }]);

        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
            .mockResolvedValueOnce(
                new Response(
                    JSON.stringify({
                        ok: false,
                        schemaVersion: 1,
                        jobId: 'lensa-wo-det-1',
                        worker: 'lensa',
                        task: 'wo',
                        failbackRecommended: true,
                        errorCode: 'LENSA_SESSION_EXPIRED',
                        errorMessage: 'Cookie kedaluwarsa',
                        metrics: {
                            itemsExtracted: 0,
                            pagesFetched: 1,
                            bytesDownloaded: 0,
                            durationMs: 200,
                            concurrencyInitial: 1,
                            concurrencyPeak: 1,
                            concurrencyFinal: 1,
                            peakRssMb: 12,
                            errorsNonFatal: 0,
                        },
                        data: null,
                    }),
                    { status: 502 }
                )
            )
            .mockResolvedValueOnce(
                new Response(
                    JSON.stringify({
                        ok: true,
                        schemaVersion: 1,
                        jobId: 'lensa-wo-det-2',
                        worker: 'lensa',
                        task: 'wo',
                        failbackRecommended: false,
                        metrics: {
                            itemsExtracted: 1,
                            pagesFetched: 1,
                            bytesDownloaded: 2048,
                            durationMs: 300,
                            concurrencyInitial: 16,
                            concurrencyPeak: 16,
                            concurrencyFinal: 16,
                            peakRssMb: 18,
                            errorsNonFatal: 0,
                        },
                        data: {
                            details: [
                                {
                                    header_id: 1,
                                    pemakaian_id: '55501',
                                    materials: [{ 'ID MATERIAL': 'MAT-1' }],
                                },
                            ],
                        },
                    }),
                    { status: 200 }
                )
            );
        vi.stubGlobal('fetch', fetchMock);

        const fallbackFn = vi.fn();
        const details = await runWoDetailsWithWinFallback(
            {
                headersToSync: [{ id: 1, pemakaian_id: '55501', type: 'assurance' }],
                customUsername: '20950080',
                customPassword: 'secret',
            },
            fallbackFn
        );

        expect(fallbackFn).not.toHaveBeenCalled();
        expect(details).toHaveLength(1);
        expect(mockClearCachedLensaCookies).toHaveBeenCalledWith('20950080');
        expect(mockEnsureLensaCookies).toHaveBeenNthCalledWith(2, '20950080', 'secret', {
            forceRefresh: true,
        });
        const retryBody = JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body));
        expect(retryBody.payload.targets).toEqual([
            { id: 1, pemakaianId: '55501', type: 'assurance' },
        ]);
        expect(retryBody.payload.cookies[0].value).toBe('fresh');
    });

    it('executes Intech batch using MTMS-authenticated candidate cookies and falls back cleanly on error', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
            .mockResolvedValueOnce(
                new Response(
                    JSON.stringify({
                        ok: true,
                        schemaVersion: 1,
                        jobId: 'lensa-intech-1',
                        worker: 'lensa',
                        task: 'intech',
                        failbackRecommended: false,
                        metrics: {
                            itemsExtracted: 20,
                            pagesFetched: 20,
                            bytesDownloaded: 130000,
                            durationMs: 3200,
                            concurrencyInitial: 16,
                            concurrencyPeak: 24,
                            concurrencyFinal: 24,
                            peakRssMb: 31.2,
                            errorsNonFatal: 0,
                        },
                        data: {
                            usedUsername: '20950080',
                            results: [
                                {
                                    nik: '16050953',
                                    success: true,
                                    nik_teknisi: '16050953',
                                    nama_teknisi: 'BUDI',
                                    materials: [],
                                },
                            ],
                        },
                    }),
                    { status: 200 }
                )
            );
        vi.stubGlobal('fetch', fetchMock);

        const fallbackFn = vi.fn().mockResolvedValue(['playwright-fallback']);
        const batchOut = await runIntechBatchWithWinFallback(
            {
                warehouseName: 'SO Gresik',
                candidates: [{ username: '20950080', password: 'pw', source: 'pic1' }],
                niks: ['16050953'],
                onWinSuccess: async (rows, user) => ({ rows, user }),
            },
            fallbackFn
        );

        expect(fallbackFn).not.toHaveBeenCalled();
        expect(batchOut).toEqual({
            rows: [
                {
                    nik: '16050953',
                    success: true,
                    nik_teknisi: '16050953',
                    nama_teknisi: 'BUDI',
                    materials: [],
                },
            ],
            user: '20950080',
        });

        const intechReqBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
        expect(intechReqBody.payload.cookies).toHaveLength(1);
        expect(intechReqBody.payload.candidates).toBeUndefined();
        expect(intechReqBody.payload.password).toBeUndefined();

        // Simulasikan Windows Hub gagal -> otomatis fallback ke Playwright
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ETIMEDOUT')));
        const fbOut = await runIntechBatchWithWinFallback(
            {
                warehouseName: 'SO Gresik',
                candidates: [{ username: '20950080', password: 'pw', source: 'pic1' }],
                niks: ['16050953'],
                onWinSuccess: async () => [],
            },
            fallbackFn
        );
        expect(fbOut).toEqual(['playwright-fallback']);
        expect(fallbackFn).toHaveBeenCalledTimes(1);
    });

    it('does not fall back to Playwright when MTMS credential login fails (prevents duplicate SSO strikes)', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(() =>
                Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))
            )
        );
        mockEnsureLensaCookies.mockRejectedValueOnce(
            new LensaAuthError('LENSA_INVALID_CREDENTIALS', '21970126', 'Password salah')
        );

        const fallbackFn = vi.fn();
        await expect(
            runWoHeadersWithWinFallback(
                {
                    existingPemakaianIds: [],
                    customUsername: '21970126',
                    customPassword: 'wrong',
                },
                fallbackFn
            )
        ).rejects.toThrow('Password salah');
        expect(fallbackFn).not.toHaveBeenCalled();

        // In Intech batch: PIC 1 fails wrong password -> fails back to PIC 2 (same username, right password) -> succeeds!
        mockEnsureLensaCookies
            .mockRejectedValueOnce(
                new LensaAuthError('LENSA_INVALID_CREDENTIALS', '21970126', 'Password salah')
            )
            .mockResolvedValueOnce([
                { name: 'ui_laravel_session', value: 'pic2-fresh', domain: 'lensa', path: '/' },
            ]);
        vi.stubGlobal(
            'fetch',
            vi
                .fn()
                .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
                .mockResolvedValueOnce(
                    new Response(
                        JSON.stringify({
                            ok: true,
                            schemaVersion: 1,
                            jobId: 'lensa-intech-tuban',
                            worker: 'lensa',
                            task: 'intech',
                            failbackRecommended: false,
                            metrics: {
                                itemsExtracted: 1,
                                pagesFetched: 1,
                                bytesDownloaded: 512,
                                durationMs: 250,
                                concurrencyInitial: 8,
                                concurrencyPeak: 8,
                                concurrencyFinal: 8,
                                peakRssMb: 15,
                                errorsNonFatal: 0,
                            },
                            data: {
                                usedUsername: '21970126',
                                results: [
                                    {
                                        nik: '15887335',
                                        success: true,
                                        nik_teknisi: '15887335',
                                        nama_teknisi: 'AGUS',
                                        materials: [],
                                    },
                                ],
                            },
                        }),
                        { status: 200 }
                    )
                )
        );

        const fallbackIntech = vi.fn();
        const tubanRes = await runIntechBatchWithWinFallback(
            {
                warehouseName: 'SO Tuban',
                candidates: [
                    { username: '21970126', password: 'wrong', source: 'pic1' },
                    { username: '21970126', password: 'right', source: 'pic2' },
                ],
                niks: ['15887335'],
                onWinSuccess: async (rows) => rows,
            },
            fallbackIntech
        );
        expect(fallbackIntech).not.toHaveBeenCalled();
        expect(tubanRes).toHaveLength(1);

        // If all candidates fail authentication, Playwright failback must NOT re-submit the same credentials
        vi.stubGlobal(
            'fetch',
            vi.fn(() =>
                Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }))
            )
        );
        mockEnsureLensaCookies
            .mockRejectedValueOnce(
                new LensaAuthError('LENSA_INVALID_CREDENTIALS', '21970126', 'Password 1 salah')
            )
            .mockRejectedValueOnce(
                new LensaAuthError('LENSA_ACCOUNT_LOCKED', '21970126', 'User Terkunci')
            );
        await expect(
            runIntechBatchWithWinFallback(
                {
                    warehouseName: 'SO Tuban',
                    candidates: [
                        { username: '21970126', password: 'wrong1', source: 'pic1' },
                        { username: '21970126', password: 'wrong2', source: 'pic2' },
                    ],
                    niks: ['15887335'],
                    onWinSuccess: async (rows) => rows,
                },
                fallbackIntech
            )
        ).rejects.toThrow('User Terkunci');
        expect(fallbackIntech).not.toHaveBeenCalled();
    });
});
