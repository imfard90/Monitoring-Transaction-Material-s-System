'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
    pollScraperJob,
    type ScraperJobStatusPayload,
    ScraperPollingAbortedError,
} from '@/lib/utils/poll-scraper-job';
import type {
    ActiveScraperJobInfo,
    ActiveScraperJobLookupResult,
} from '@/lib/workers/active-scraper-job';

export interface UseScraperPollingOptions<TData> {
    toastId: string;
    loadingMessage: string;
    resumeMessage?: string;
    trigger: () => Promise<{ success: true; jobId: string } | { success: false; error: string }>;
    checkStatus: (jobId: string) => Promise<ScraperJobStatusPayload<TData>>;
    getActiveJob?: () => Promise<ActiveScraperJobLookupResult>;
    initialActiveJob?: ActiveScraperJobInfo | null;
    enabled?: boolean;
    onSuccess: (data: TData) => string;
    onCronFinished?: () => void;
}

const CRON_POLL_INTERVAL_MS = 5000;
const CRON_POLL_MAX_MS = 30 * 60 * 1000;
const MAX_CRON_STATUS_ERRORS = 5;

/**
 * Tracks the latest active poll token per toast ID across component instances so an
 * unmounted instance's deferred pause toast never overwrites a freshly mounted instance.
 */
const activeToastTokens = new Map<string, symbol>();

function isLockConflictMessage(message: string): boolean {
    return /sedang berjalan|overlap/i.test(message);
}

/**
 * Shared client hook for triggering and polling background scraper jobs.
 * Keeps the trigger button disabled for the entire job lifecycle (dispatch + polling),
 * stays immune to React 19 StrictMode double-mounts, gracefully pauses browser polling
 * on navigation/unmount without false error toasts, and auto-resumes active jobs.
 */
export function useScraperPolling<TData>({
    toastId,
    loadingMessage,
    resumeMessage,
    trigger,
    checkStatus,
    getActiveJob,
    initialActiveJob = null,
    enabled = true,
    onSuccess,
    onCronFinished,
}: UseScraperPollingOptions<TData>) {
    const [isScraping, setIsScraping] = useState(() => Boolean(enabled && initialActiveJob));
    const [statusMessage, setStatusMessage] = useState<string | null>(() =>
        enabled && initialActiveJob ? initialActiveJob.message : null
    );

    const inFlightRef = useRef(false);
    const abortRef = useRef<AbortController | null>(null);
    const unmountedRef = useRef(false);
    const runCounterRef = useRef(0);
    const pausedToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const onSuccessRef = useRef(onSuccess);
    const onCronFinishedRef = useRef(onCronFinished);
    const watchCronUntilDoneRef = useRef<(initialMsg: string) => Promise<void>>(async () => {});

    const releaseToastToken = useCallback(
        (token: symbol) => {
            if (activeToastTokens.get(toastId) === token) {
                activeToastTokens.delete(toastId);
            }
        },
        [toastId]
    );

    const runManualPoll = useCallback(
        async (existingJobId?: string) => {
            if (inFlightRef.current) return;
            inFlightRef.current = true;

            const myRunId = ++runCounterRef.current;
            const myToastToken = Symbol(toastId);
            activeToastTokens.set(toastId, myToastToken);

            const controller = new AbortController();
            abortRef.current = controller;
            let handedOff = false;

            const isCurrentRun = () =>
                !unmountedRef.current &&
                !controller.signal.aborted &&
                runCounterRef.current === myRunId;

            if (pausedToastTimerRef.current !== null) {
                clearTimeout(pausedToastTimerRef.current);
                pausedToastTimerRef.current = null;
            }

            setIsScraping(true);
            const initialMsg = existingJobId
                ? resumeMessage || 'Melanjutkan pemantauan scraping yang masih berjalan...'
                : loadingMessage;
            setStatusMessage(initialMsg);
            toast.loading(initialMsg, { id: toastId });

            try {
                const data = await pollScraperJob<TData>({
                    ...(existingJobId ? { jobId: existingJobId } : { trigger }),
                    checkStatus,
                    signal: controller.signal,
                    onStatusUpdate: (status) => {
                        if (status.message && isCurrentRun()) {
                            setStatusMessage(status.message);
                            toast.loading(status.message, { id: toastId });
                        }
                    },
                });

                if (!isCurrentRun()) return;
                releaseToastToken(myToastToken);
                const successMsg = onSuccessRef.current(data);
                toast.success(successMsg, { id: toastId });
            } catch (err: unknown) {
                if (err instanceof ScraperPollingAbortedError) {
                    // Defer briefly so React StrictMode remounts or fast route bounces claim activeToastTokens first
                    pausedToastTimerRef.current = setTimeout(() => {
                        pausedToastTimerRef.current = null;
                        if (activeToastTokens.get(toastId) === myToastToken) {
                            activeToastTokens.delete(toastId);
                            toast.info(
                                'Scraping tetap berjalan di latar belakang. Buka kembali halaman ini untuk melihat progres.',
                                { id: toastId }
                            );
                        }
                    }, 50);
                    return;
                }

                if (!isCurrentRun()) return;

                const message = err instanceof Error ? err.message : 'Unknown error';

                // Only probe active job on trigger lock conflict (not auth/dispatch/network errors)
                if (!existingJobId && getActiveJob && isLockConflictMessage(message)) {
                    const activeRes = await getActiveJob().catch(() => null);
                    if (!isCurrentRun()) return;

                    if (activeRes?.status === 'unauthorized') {
                        releaseToastToken(myToastToken);
                        toast.error('Sesi Anda telah berakhir. Silakan login kembali.', {
                            id: toastId,
                        });
                        return;
                    }
                    if (activeRes?.status === 'active') {
                        if (activeRes.job.kind === 'manual' && activeRes.job.jobId) {
                            handedOff = true;
                            inFlightRef.current = false;
                            void runManualPoll(activeRes.job.jobId);
                            return;
                        }
                        if (activeRes.job.kind === 'cron') {
                            releaseToastToken(myToastToken);
                            toast.info(activeRes.job.message, { id: toastId });
                            handedOff = true;
                            inFlightRef.current = false;
                            void watchCronUntilDoneRef.current(activeRes.job.message);
                            return;
                        }
                    }
                }

                releaseToastToken(myToastToken);
                toast.error(`Scraping gagal: ${message}`, { id: toastId });
            } finally {
                if (runCounterRef.current === myRunId && !handedOff) {
                    abortRef.current = null;
                    inFlightRef.current = false;
                    if (!unmountedRef.current) {
                        setIsScraping(false);
                        setStatusMessage(null);
                    }
                }
            }
        },
        [
            checkStatus,
            getActiveJob,
            loadingMessage,
            releaseToastToken,
            resumeMessage,
            toastId,
            trigger,
        ]
    );

    const watchCronUntilDone = useCallback(
        async (initialMsg: string) => {
            if (!getActiveJob || inFlightRef.current) return;
            inFlightRef.current = true;

            const myRunId = ++runCounterRef.current;
            const myToastToken = Symbol(toastId);
            activeToastTokens.set(toastId, myToastToken);

            const controller = new AbortController();
            abortRef.current = controller;
            let handedOff = false;
            let consecutiveErrors = 0;

            const isCurrentRun = () =>
                !unmountedRef.current &&
                !controller.signal.aborted &&
                runCounterRef.current === myRunId;

            setIsScraping(true);
            setStatusMessage(initialMsg);

            const startedAt = Date.now();

            try {
                while (isCurrentRun() && Date.now() - startedAt < CRON_POLL_MAX_MS) {
                    await new Promise<void>((resolve) => {
                        if (controller.signal.aborted) {
                            resolve();
                            return;
                        }
                        const onAbort = () => {
                            clearTimeout(timer);
                            resolve();
                        };
                        const timer = setTimeout(() => {
                            controller.signal.removeEventListener('abort', onAbort);
                            resolve();
                        }, CRON_POLL_INTERVAL_MS);
                        controller.signal.addEventListener('abort', onAbort, { once: true });
                    });

                    if (!isCurrentRun()) return;

                    let activeRes: ActiveScraperJobLookupResult;
                    try {
                        activeRes = await getActiveJob();
                        consecutiveErrors = 0;
                    } catch {
                        if (!isCurrentRun()) return;
                        consecutiveErrors++;
                        if (consecutiveErrors >= MAX_CRON_STATUS_ERRORS) {
                            releaseToastToken(myToastToken);
                            toast.error(
                                'Koneksi ke server terputus saat memantau sinkronisasi terjadwal.',
                                { id: toastId }
                            );
                            return;
                        }
                        continue;
                    }

                    if (!isCurrentRun()) return;

                    if (activeRes.status === 'unauthorized') {
                        releaseToastToken(myToastToken);
                        toast.error('Sesi Anda telah berakhir. Silakan login kembali.', {
                            id: toastId,
                        });
                        return;
                    }

                    if (activeRes.status === 'idle') {
                        releaseToastToken(myToastToken);
                        onCronFinishedRef.current?.();
                        toast.success('Sinkronisasi terjadwal telah selesai.', { id: toastId });
                        return;
                    }

                    if (activeRes.job.kind === 'manual' && activeRes.job.jobId) {
                        handedOff = true;
                        inFlightRef.current = false;
                        void runManualPoll(activeRes.job.jobId);
                        return;
                    }

                    setStatusMessage(activeRes.job.message);
                }

                if (isCurrentRun()) {
                    toast.info(
                        'Pemantauan sinkronisasi terjadwal melebihi batas waktu. Muat ulang halaman untuk status terbaru.',
                        { id: toastId }
                    );
                }
            } finally {
                if (!handedOff) {
                    releaseToastToken(myToastToken);
                }
                if (runCounterRef.current === myRunId && !handedOff) {
                    abortRef.current = null;
                    inFlightRef.current = false;
                    if (!unmountedRef.current) {
                        setIsScraping(false);
                        setStatusMessage(null);
                    }
                }
            }
        },
        [getActiveJob, releaseToastToken, runManualPoll, toastId]
    );

    useEffect(() => {
        onSuccessRef.current = onSuccess;
    }, [onSuccess]);

    useEffect(() => {
        onCronFinishedRef.current = onCronFinished;
    }, [onCronFinished]);

    useEffect(() => {
        watchCronUntilDoneRef.current = watchCronUntilDone;
    }, [watchCronUntilDone]);

    // Separate true mount/unmount lifecycle so URL/filter refreshes never abort active polling
    useEffect(() => {
        unmountedRef.current = false;
        if (pausedToastTimerRef.current !== null) {
            clearTimeout(pausedToastTimerRef.current);
            pausedToastTimerRef.current = null;
        }

        return () => {
            unmountedRef.current = true;
            runCounterRef.current += 1;
            inFlightRef.current = false;
            abortRef.current?.abort();
            abortRef.current = null;
        };
    }, []);

    const initialKind = initialActiveJob?.kind ?? null;
    const initialJobId = initialActiveJob?.jobId ?? null;
    const initialMessage = initialActiveJob?.message ?? null;

    useEffect(() => {
        if (!enabled || inFlightRef.current || !initialKind) return;

        if (initialKind === 'manual' && initialJobId) {
            void runManualPoll(initialJobId);
        } else if (initialKind === 'cron' && initialMessage) {
            void watchCronUntilDone(initialMessage);
        }
    }, [enabled, initialJobId, initialKind, initialMessage, runManualPoll, watchCronUntilDone]);

    const startScraping = useCallback(() => {
        if (!enabled || inFlightRef.current) return;
        void runManualPoll();
    }, [enabled, runManualPoll]);

    return {
        isScraping,
        statusMessage,
        startScraping,
    };
}
