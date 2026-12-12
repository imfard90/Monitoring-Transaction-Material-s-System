import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    runIntechBatchWithWinFallback,
    runWoHeadersWithWinFallback,
} from '@/lib/lensa-scraper/lensa-win-bridge';
import type { RejectedWOLensaItem, WOLensaHeader } from '@/lib/lensa-scraper/lensa-wo-scraper';

describe('lensa-win-bridge', () => {
    beforeEach(() => {
        vi.stubEnv('WIN_SYNC_BRIDGE_URL', 'http://192.168.196.61:4081');
        vi.stubEnv('WIN_SYNC_BRIDGE_TOKEN', 'secret-token');
        vi.restoreAllMocks();
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    it('returns WO headers and populates rejectedResults when Windows Hub succeeds', async () => {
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

        vi.stubGlobal(
            'fetch',
            vi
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
                            },
                        }),
                        { status: 200, headers: { 'Content-Type': 'application/json' } }
                    )
                )
        );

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
    });

    it('executes Intech batch across Windows Hub with >10 AIMD peak concurrency and falls back cleanly on error', async () => {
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
});
