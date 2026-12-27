import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockCreateImportJob = vi.fn();
const mockInsertRawStaging = vi.fn();
const mockCallSp = vi.fn();
const mockUpdateImportJob = vi.fn();
const mockGetCachedSnapshot = vi.fn();
const mockSaveCachedCookies = vi.fn();
const mockClearCachedCookies = vi.fn();
const mockCheckIntranet = vi.fn();
const mockLoginCookies = vi.fn();

vi.mock('@/lib/repositories/kpro.repository', () => ({
    kproRepository: {
        createImportJob: (...args: unknown[]) => mockCreateImportJob(...args),
        insertRawStagingBatch: (...args: unknown[]) => mockInsertRawStaging(...args),
        callProcessKproStaging: (...args: unknown[]) => mockCallSp(...args),
        updateImportJob: (...args: unknown[]) => mockUpdateImportJob(...args),
    },
}));

vi.mock('@/lib/kpro/kpro-auth', () => ({
    getCachedKproCookiesSnapshot: (...args: unknown[]) => mockGetCachedSnapshot(...args),
    saveCachedKproCookies: (...args: unknown[]) => mockSaveCachedCookies(...args),
    clearCachedCookies: (...args: unknown[]) => mockClearCachedCookies(...args),
    checkIntranetConnection: (...args: unknown[]) => mockCheckIntranet(...args),
    loginAndGetCookies: (...args: unknown[]) => mockLoginCookies(...args),
}));

import { tryExecuteKproSyncViaWindows } from '@/lib/kpro/kpro-win-bridge';

describe('kpro-win-bridge', () => {
    beforeEach(() => {
        vi.stubEnv('WIN_SYNC_BRIDGE_URL', 'http://192.168.196.61:4081');
        vi.stubEnv('WIN_SYNC_BRIDGE_TOKEN', 'sync-token');
        vi.clearAllMocks();
        mockGetCachedSnapshot.mockResolvedValue([
            {
                name: 'bigbox12',
                value: 'cookie-val',
                domain: 'kpro.telkom.co.id',
                path: '/',
                expires: -1,
                httpOnly: true,
                secure: true,
                sameSite: 'Lax',
            },
        ]);
        mockCreateImportJob.mockResolvedValue(99);
        mockInsertRawStaging.mockResolvedValue(1);
        mockCallSp.mockResolvedValue({ totalStaging: 1, compworkUpserted: 1, errorCount: 0 });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    it('streams K-PRO data via Windows Hub and ingests Postgres ETL preserving JATIM+BARAT plus', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
            .mockResolvedValueOnce(
                new Response(
                    JSON.stringify({
                        ok: true,
                        schemaVersion: 1,
                        jobId: 'kpro-1',
                        worker: 'kpro',
                        task: 'sync',
                        failbackRecommended: false,
                        metrics: {
                            itemsExtracted: 2,
                            pagesFetched: 3,
                            bytesDownloaded: 2048,
                            durationMs: 700,
                            concurrencyInitial: 2,
                            concurrencyPeak: 2,
                            concurrencyFinal: 2,
                            peakRssMb: 28,
                            errorsNonFatal: 0,
                        },
                        data: {
                            targets: [
                                {
                                    witel: 'JATIM+BARAT',
                                    psbType: 'CREATE',
                                    fileName: 'kpro_JATIM_BARAT_CREATE.html',
                                    fileSize: 2048,
                                    totalRows: 1,
                                    headers: ['WONUM', 'STATUS'],
                                    rawRecords: [{ WONUM: 'WO1', STATUS: 'COMPWORK' }],
                                },
                            ],
                            updatedCookies: [{ name: 'bigbox12', value: 'cookie-val-2' }],
                        },
                    }),
                    { status: 200 }
                )
            );
        vi.stubGlobal('fetch', fetchMock);

        const res = await tryExecuteKproSyncViaWindows({
            witels: ['JATIM+BARAT'],
            psbTypes: ['CREATE'],
            startStr: '2026-11-12',
            endStr: '2026-12-12',
        });

        expect(res).not.toBeNull();
        expect(res?.totalCompworkUpserted).toBe(1);
        expect(mockCreateImportJob).toHaveBeenCalledWith('kpro_JATIM_BARAT_CREATE.html', 2048);
        expect(mockSaveCachedCookies).toHaveBeenCalledWith(
            expect.arrayContaining([
                expect.objectContaining({ name: 'bigbox12', value: 'cookie-val-2' }),
            ])
        );

        const bodySent = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
        expect(bodySent.payload.targets[0].url).toContain('witel=JATIM+BARAT');
        expect(bodySent.payload.targets[0].url).not.toContain('witel=JATIM%2BBARAT');
    });

    it('returns null on offline Windows Hub so kpro-service automatically fails back', async () => {
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
        const res = await tryExecuteKproSyncViaWindows({
            witels: ['SURAMADU'],
            psbTypes: ['CREATE'],
            startStr: '2026-12-10',
            endStr: '2026-12-12',
        });
        expect(res).toBeNull();
        expect(mockCreateImportJob).not.toHaveBeenCalled();
    });

    it('returns null and triggers failback when Windows Hub returns incomplete witel/psb targets (e.g. 1 of 2)', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
            .mockResolvedValueOnce(
                new Response(
                    JSON.stringify({
                        ok: true,
                        schemaVersion: 1,
                        jobId: 'kpro-partial',
                        worker: 'kpro',
                        task: 'sync',
                        failbackRecommended: false,
                        metrics: {
                            itemsExtracted: 1,
                            pagesFetched: 2,
                            bytesDownloaded: 1024,
                            durationMs: 400,
                            concurrencyInitial: 2,
                            concurrencyPeak: 2,
                            concurrencyFinal: 2,
                            peakRssMb: 18,
                            errorsNonFatal: 0,
                        },
                        data: {
                            targets: [
                                {
                                    witel: 'SURAMADU',
                                    psbType: 'PDA',
                                    fileName: 'kpro_SURAMADU_PDA.html',
                                    fileSize: 1024,
                                    totalRows: 1,
                                    headers: ['WONUM', 'STATUS'],
                                    rawRecords: [{ WONUM: 'WO2', STATUS: 'COMPWORK' }],
                                },
                            ],
                        },
                    }),
                    { status: 200 }
                )
            );
        vi.stubGlobal('fetch', fetchMock);

        const res = await tryExecuteKproSyncViaWindows({
            witels: ['SURAMADU'],
            psbTypes: ['CREATE', 'PDA'],
            startStr: '2026-12-10',
            endStr: '2026-12-12',
        });

        expect(res).toBeNull();
        expect(mockCreateImportJob).not.toHaveBeenCalled();
    });

    it('returns null and marks job FAILED if ETL staging/SP fails mid-loop so kpro-service fails back instead of falsely succeeding', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
            .mockResolvedValueOnce(
                new Response(
                    JSON.stringify({
                        ok: true,
                        schemaVersion: 1,
                        jobId: 'kpro-etl-fail',
                        worker: 'kpro',
                        task: 'sync',
                        failbackRecommended: false,
                        metrics: {
                            itemsExtracted: 1,
                            pagesFetched: 1,
                            bytesDownloaded: 1024,
                            durationMs: 300,
                            concurrencyInitial: 2,
                            concurrencyPeak: 2,
                            concurrencyFinal: 2,
                            peakRssMb: 20,
                            errorsNonFatal: 0,
                        },
                        data: {
                            targets: [
                                {
                                    witel: 'SURAMADU',
                                    psbType: 'CREATE',
                                    fileName: 'kpro_SURAMADU_CREATE.html',
                                    fileSize: 1024,
                                    totalRows: 1,
                                    headers: ['WONUM', 'STATUS'],
                                    rawRecords: [{ WONUM: 'WO1', STATUS: 'COMPWORK' }],
                                },
                            ],
                        },
                    }),
                    { status: 200 }
                )
            );
        vi.stubGlobal('fetch', fetchMock);
        mockCallSp.mockResolvedValueOnce({ totalStaging: 1, compworkUpserted: 0, errorCount: 1 });

        const res = await tryExecuteKproSyncViaWindows({
            witels: ['SURAMADU'],
            psbTypes: ['CREATE'],
            startStr: '2026-12-10',
            endStr: '2026-12-12',
        });

        expect(res).toBeNull();
        expect(mockUpdateImportJob).toHaveBeenCalledWith(99, 'FAILED', { errorRows: 1 });
    });
});
