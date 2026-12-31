export interface ScraperJobStatusPayload<TData = unknown> {
    status: string;
    data?: TData;
    error?: string;
    message?: string;
}

export class ScraperPollingAbortedError extends Error {
    constructor(message = 'Pemantauan scraping dibatalkan.') {
        super(message);
        this.name = 'ScraperPollingAbortedError';
    }
}

type PollScraperJobSource =
    | {
          trigger: () => Promise<
              { success: true; jobId: string } | { success: false; error: string }
          >;
          jobId?: undefined;
      }
    | {
          /** Langsung pantau jobId yang sudah berjalan (mis. saat kembali ke halaman setelah navigasi). */
          jobId: string;
          trigger?: () => Promise<
              { success: true; jobId: string } | { success: false; error: string }
          >;
      };

export type PollScraperJobOptions<TData> = PollScraperJobSource & {
    checkStatus: (jobId: string) => Promise<ScraperJobStatusPayload<TData>>;
    intervalMs?: number;
    maxDurationMs?: number;
    maxConsecutiveErrors?: number;
    onStartDone?: () => void;
    onStatusUpdate?: (status: ScraperJobStatusPayload<TData>) => void;
    signal?: AbortSignal;
};

/**
 * Triggers (or resumes) a background scraper job and polls its Redis status until terminal
 * completion, expiration (`not_found`), auth loss (`unauthorized`), client abort, or max deadline.
 */
export async function pollScraperJob<TData>(options: PollScraperJobOptions<TData>): Promise<TData> {
    const intervalMs = options.intervalMs ?? 3000;
    const maxDurationMs = options.maxDurationMs ?? 26 * 60 * 1000;
    const maxConsecutiveErrors = options.maxConsecutiveErrors ?? 10;

    if (options.signal?.aborted) {
        options.onStartDone?.();
        throw new ScraperPollingAbortedError();
    }

    let resolvedJobId: string;
    const isResume = Boolean(options.jobId);

    if (options.jobId) {
        resolvedJobId = options.jobId;
        options.onStartDone?.();
    } else if (options.trigger) {
        let res: { success: true; jobId: string } | { success: false; error: string };
        try {
            res = await options.trigger();
        } finally {
            options.onStartDone?.();
        }

        if (options.signal?.aborted) {
            throw new ScraperPollingAbortedError();
        }

        if (!res.success) {
            throw new Error(res.error || 'Gagal memulai scraping.');
        }

        resolvedJobId = res.jobId;
    } else {
        throw new Error('Trigger atau jobId scraping wajib disediakan.');
    }

    const startedAt = Date.now();
    let consecutiveErrors = 0;

    return new Promise<TData>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let settled = false;

        const finish = (cb: () => void) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
            cb();
        };

        const onAbort = () => {
            finish(() => reject(new ScraperPollingAbortedError()));
        };

        if (options.signal?.aborted) {
            onAbort();
            return;
        }
        options.signal?.addEventListener('abort', onAbort, { once: true });

        const tick = async () => {
            if (settled) return;
            if (Date.now() - startedAt >= maxDurationMs) {
                finish(() =>
                    reject(
                        new Error(
                            'Proses scraping melebihi batas waktu tunggu di browser. Silakan periksa status terbaru beberapa saat lagi.'
                        )
                    )
                );
                return;
            }

            try {
                const status = await options.checkStatus(resolvedJobId);
                if (settled) return;
                consecutiveErrors = 0;

                if (status.status === 'success') {
                    finish(() => resolve(status.data as TData));
                    return;
                }
                if (status.status === 'error') {
                    finish(() => reject(new Error(status.error || 'Scraping gagal dijalankan.')));
                    return;
                }
                if (status.status === 'not_found') {
                    finish(() =>
                        reject(
                            new Error(
                                'Status job tidak ditemukan atau sudah kedaluwarsa di server.'
                            )
                        )
                    );
                    return;
                }
                if (status.status === 'unauthorized') {
                    finish(() =>
                        reject(new Error('Sesi Anda telah berakhir. Silakan login kembali.'))
                    );
                    return;
                }

                options.onStatusUpdate?.(status);
            } catch {
                if (settled) return;
                consecutiveErrors++;
                if (consecutiveErrors >= maxConsecutiveErrors) {
                    finish(() =>
                        reject(
                            new Error('Koneksi ke server terputus saat memantau progres scraping.')
                        )
                    );
                    return;
                }
            }

            if (!settled) {
                timer = setTimeout(() => {
                    void tick();
                }, intervalMs);
            }
        };

        timer = setTimeout(
            () => {
                void tick();
            },
            isResume ? 0 : intervalMs
        );
    });
}
