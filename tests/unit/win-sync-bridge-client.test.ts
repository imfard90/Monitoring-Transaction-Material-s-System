import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    checkWinSyncBridgeHealth,
    dispatchWinSyncJob,
    executeWithWinSyncFailback,
    WinSyncBridgeError,
} from '@/lib/workers/win-sync-bridge-client';

describe('win-sync-bridge-client', () => {
    beforeEach(() => {
        vi.stubEnv('WIN_SYNC_BRIDGE_URL', 'http://192.168.196.61:4081');
        vi.stubEnv('WIN_SYNC_BRIDGE_TOKEN', 'sync-token-xyz');
        vi.restoreAllMocks();
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    it('returns configured=false when url or token missing', async () => {
        vi.stubEnv('WIN_SYNC_BRIDGE_URL', '');
        vi.stubEnv('WIN_SYNC_BRIDGE_TOKEN', '');
        const health = await checkWinSyncBridgeHealth();
        expect(health).toEqual({ configured: false, online: false, busy: false });
    });

    it('parses RAM budget metrics from /health', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue(
                new Response(
                    JSON.stringify({
                        ok: true,
                        hostname: 'HP',
                        busy: false,
                        freeRamMb: 3480,
                        ramBudget50PctMb: 1740,
                        activeWorkers: 0,
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } }
                )
            )
        );

        const health = await checkWinSyncBridgeHealth();
        expect(health).toEqual({
            configured: true,
            online: true,
            busy: false,
            hostname: 'HP',
            freeRamMb: 3480,
            ramBudgetMb: 1740,
            activeWorkers: 0,
        });
    });

    it('falls back immediately to existing worker when bridge unconfigured or offline', async () => {
        vi.stubEnv('WIN_SYNC_BRIDGE_URL', '');
        const fallbackUnconf = vi.fn().mockResolvedValue('existing-unconfigured');
        const res1 = await executeWithWinSyncFailback({
            worker: 'lensa',
            task: 'out',
            label: 'test-unconfigured',
            winFn: async () => {
                throw new Error('should not be called');
            },
            fallbackFn: fallbackUnconf,
        });
        expect(res1).toBe('existing-unconfigured');
        expect(fallbackUnconf).toHaveBeenCalledTimes(1);

        vi.stubEnv('WIN_SYNC_BRIDGE_URL', 'http://192.168.196.61:4081');
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));
        const fallbackOffline = vi.fn().mockResolvedValue('existing-offline');
        const res2 = await executeWithWinSyncFailback({
            worker: 'lensa',
            task: 'out',
            label: 'test-offline',
            winFn: async () => {
                throw new Error('should not be called');
            },
            fallbackFn: fallbackOffline,
        });
        expect(res2).toBe('existing-offline');
        expect(fallbackOffline).toHaveBeenCalledTimes(1);
    });

    it('falls back to existing when Windows worker returns failbackRecommended=true', async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ ok: true, hostname: 'HP' }), { status: 200 })
            )
            .mockResolvedValueOnce(
                new Response(
                    JSON.stringify({
                        ok: false,
                        schemaVersion: 1,
                        jobId: 'j1',
                        worker: 'lensa',
                        task: 'wo',
                        failbackRecommended: true,
                        errorCode: 'NETWORK_ERROR',
                        errorMessage: 'Upstream timeout',
                        metrics: {
                            itemsExtracted: 0,
                            pagesFetched: 1,
                            bytesDownloaded: 0,
                            durationMs: 500,
                            concurrencyInitial: 16,
                            concurrencyPeak: 16,
                            concurrencyFinal: 8,
                            peakRssMb: 18,
                            errorsNonFatal: 1,
                        },
                        data: null,
                    }),
                    { status: 502, headers: { 'Content-Type': 'application/json' } }
                )
            );
        vi.stubGlobal('fetch', fetchMock);

        const fallbackFn = vi.fn().mockResolvedValue(['fallback-item']);
        const out = await executeWithWinSyncFailback({
            worker: 'lensa',
            task: 'wo',
            label: 'test-failback',
            winFn: async () => {
                const env = await dispatchWinSyncJob<{ headers: string[] }>({
                    worker: 'lensa',
                    task: 'wo',
                    payload: { mode: 'headers' },
                });
                return { result: env.data.headers, metrics: env.metrics };
            },
            fallbackFn,
        });

        expect(out).toEqual(['fallback-item']);
        expect(fallbackFn).toHaveBeenCalledTimes(1);
    });

    it('does not silently fallback when failbackRecommended=false', async () => {
        vi.stubGlobal(
            'fetch',
            vi
                .fn()
                .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
                .mockResolvedValueOnce(
                    new Response(
                        JSON.stringify({
                            ok: false,
                            schemaVersion: 1,
                            jobId: 'j2',
                            worker: 'proactive',
                            task: 'pid',
                            failbackRecommended: false,
                            errorCode: 'SESSION_EXPIRED_HUMAN',
                            errorMessage: 'Captcha required',
                            metrics: {
                                itemsExtracted: 0,
                                pagesFetched: 0,
                                bytesDownloaded: 0,
                                durationMs: 100,
                                concurrencyInitial: 1,
                                concurrencyPeak: 1,
                                concurrencyFinal: 1,
                                peakRssMb: 14,
                                errorsNonFatal: 0,
                            },
                            data: null,
                        }),
                        { status: 502 }
                    )
                )
        );

        const fallbackFn = vi.fn();
        await expect(
            executeWithWinSyncFailback({
                worker: 'proactive',
                task: 'pid',
                label: 'test-no-failback',
                winFn: async () => {
                    const env = await dispatchWinSyncJob<{ rows: unknown[] }>({
                        worker: 'proactive',
                        task: 'pid',
                        payload: {},
                    });
                    return { result: env.data.rows, metrics: env.metrics };
                },
                fallbackFn,
            })
        ).rejects.toThrowError(WinSyncBridgeError);
        expect(fallbackFn).not.toHaveBeenCalled();
    });

    it('marks HTTP 401/403 from Windows Hub with explicit AUTH_REJECTED diagnostic', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue(new Response('Unauthorized', { status: 401 }))
        );
        const health = await checkWinSyncBridgeHealth();
        expect(health.configured).toBe(true);
        expect(health.online).toBe(false);
        expect(health.error).toContain('AUTH_REJECTED: HTTP 401');
    });

    it('gives HTTP fetch client +15s grace buffer above worker timeoutSecs', async () => {
        vi.useFakeTimers();
        try {
            let capturedSignal: AbortSignal | undefined;
            const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
                capturedSignal = init?.signal ?? undefined;
                return new Promise<Response>((_resolve, reject) => {
                    capturedSignal?.addEventListener('abort', () => {
                        reject(new Error('Aborted'));
                    });
                });
            });
            vi.stubGlobal('fetch', fetchMock);

            const jobPromise = dispatchWinSyncJob({
                worker: 'lensa',
                task: 'out',
                payload: {},
                timeoutMs: 20_000,
            });
            const caught = jobPromise.catch((e) => e);

            // At 25s (past worker 20s timeoutSecs, before 20s + 15s grace buffer), HTTP client must still wait
            await vi.advanceTimersByTimeAsync(25_000);
            expect(capturedSignal?.aborted).toBe(false);

            // Past 35s grace deadline, HTTP client aborts cleanly
            await vi.advanceTimersByTimeAsync(11_000);
            expect(capturedSignal?.aborted).toBe(true);
            const err = await caught;
            expect(err).toBeInstanceOf(WinSyncBridgeError);
        } finally {
            vi.useRealTimers();
        }
    });
});
