/**
 * Wraps any promise with a hard timeout that cleans up its timer once settled.
 */
export async function withPromiseTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    label: string
): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error(`Timeout (${timeoutMs}ms) saat ${label}`));
                }, timeoutMs);
                if (typeof timer.unref === 'function') {
                    timer.unref();
                }
            }),
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}
