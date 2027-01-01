import { parse } from 'date-fns';
import { type Browser, type BrowserServer, chromium, type Page } from 'playwright';
import { actionLogger } from '@/lib/logger';
import {
    clearLensaAuthErrorSafe,
    persistLensaAuthErrorSafe,
} from '@/lib/services/lensa-auth-status';
import { withPromiseTimeout } from '@/lib/utils/promise-timeout';
import {
    WORKER_BROWSER_KEY,
    WORKER_BROWSER_TTL_SECONDS,
    type WorkerBrowserSnapshot,
} from '@/lib/workers/worker-client';
import { redis } from '../redis';
import {
    assertCanAttemptLensaLogin,
    classifyLensaLoginFailure,
    clearLensaAuthGuards,
    computeLensaCredentialDigest,
    isLensaAccountLockedError,
    isLensaAuthError,
    LENSA_SESSION_KEY_PREFIX,
    LensaAuthError,
    recordLensaAuthFailure,
    recordLensaAuthSuccess,
} from './lensa-auth-guard';

export { clearLensaAuthGuards, isLensaAccountLockedError, isLensaAuthError, LensaAuthError };

let globalBrowser: Browser | null = null;
let globalServer: BrowserServer | null = null;
let browserLastLaunched = 0;
let launchPromise: Promise<Browser> | null = null;

// Active operations / leases counter to prevent closing browser during running processes
let activeOperationsCount = 0;
let oldestActiveLeaseAt: number | null = null;
let lastLeaseActivityAt = 0;
let idleCloseTimer: NodeJS.Timeout | null = null;

const PLAYWRIGHT_PROTOCOL_TIMEOUT_MS = 15_000;
const PLAYWRIGHT_LAUNCH_TIMEOUT_MS = 30_000;
const PLAYWRIGHT_CLOSE_TIMEOUT_MS = 8_000;
const PLAYWRIGHT_EVAL_TIMEOUT_MS = 10_000;
const LENSA_LOGIN_TOTAL_TIMEOUT_MS = 90_000;

export { withPromiseTimeout };

export function touchBrowserLeaseActivity(): void {
    lastLeaseActivityAt = Date.now();
}

// Idle timeout before automatically closing Chromium after all tasks finish (2 minutes)
const BROWSER_IDLE_TIMEOUT_MS = 2 * 60 * 1000;

// Refresh browser every 30 min to prevent memory bloat from accumulated state.
// Contexts are closed per-scrape; this reaps the underlying Chromium process.
const BROWSER_MAX_AGE_MS = 30 * 60 * 1000;

/**
 * Maximum number of browser contexts allowed to stay open simultaneously.
 *
 * Playwright contexts are the unit that leaks: every `setupContext()` call opens
 * one, and a scrape that throws before its `finally { context.close() }` (or a
 * context whose close is rejected) leaves it behind. Chromium spawns a process
 * group per context, so a handful of leaked contexts turns into dozens of
 * headless Chrome processes.
 */
const MAX_OPEN_CONTEXTS = 10;

/**
 * Recursively terminates a process and all its descendants (Zygote, renderers, utilities).
 * Prevents orphan grandchildren processes from leaking in Linux/Unix environments.
 */
export async function killProcessTree(rootPid: number): Promise<void> {
    if (!rootPid || rootPid <= 0) return;
    if (process.platform !== 'linux' && process.platform !== 'darwin') {
        try {
            process.kill(rootPid, 'SIGKILL');
        } catch {
            // ignore if already exited
        }
        return;
    }

    try {
        const { exec } = await import('node:child_process');
        // Recursive shell function to kill all descendant child PIDs first, then the root
        const script = `
            reap_children() {
                local parent=$1
                local children=$(pgrep -P "$parent" 2>/dev/null)
                for child in $children; do
                    reap_children "$child"
                    kill -9 "$child" 2>/dev/null || true
                done
            }
            reap_children ${rootPid}
            kill -9 ${rootPid} 2>/dev/null || true
        `;
        exec(script, () => {});
    } catch {
        try {
            process.kill(rootPid, 'SIGKILL');
        } catch {
            // ignore
        }
    }
}

/**
 * Tracks an active scraping operation lease. Cancels any scheduled idle shutdown.
 */
export function acquireBrowserLease(): void {
    const now = Date.now();
    activeOperationsCount++;
    if (oldestActiveLeaseAt === null) {
        oldestActiveLeaseAt = now;
    }
    lastLeaseActivityAt = now;
    if (idleCloseTimer) {
        clearTimeout(idleCloseTimer);
        idleCloseTimer = null;
        actionLogger.info('[BROWSER] Operasi baru masuk, idle auto-close timer dibatalkan.');
    }
}

/**
 * Releases an active scraping operation lease. If no operations remain active,
 * schedules an idle auto-close after BROWSER_IDLE_TIMEOUT_MS.
 */
export function releaseBrowserLease(): void {
    activeOperationsCount = Math.max(0, activeOperationsCount - 1);
    lastLeaseActivityAt = Date.now();
    if (activeOperationsCount === 0) {
        oldestActiveLeaseAt = null;
        if (globalBrowser?.isConnected()) {
            scheduleIdleClose();
        }
    }
}

/**
 * Returns current count of active scraping operations using the browser.
 */
export function getActiveOperationsCount(): number {
    return activeOperationsCount;
}

function scheduleIdleClose(): void {
    if (idleCloseTimer) {
        clearTimeout(idleCloseTimer);
    }
    idleCloseTimer = setTimeout(async () => {
        if (activeOperationsCount === 0 && (globalBrowser?.isConnected() || globalServer)) {
            actionLogger.info(
                `[BROWSER] Browser idle selama ${BROWSER_IDLE_TIMEOUT_MS / 1000} detik tanpa aktivitas. Menutup browser secara otomatis.`
            );
            await closeBrowser(true).catch(() => {});
        }
    }, BROWSER_IDLE_TIMEOUT_MS);

    // Don't keep event loop alive if only this idle timer is remaining
    if (idleCloseTimer && typeof idleCloseTimer.unref === 'function') {
        idleCloseTimer.unref();
    }
}

/**
 * Publishes the browser snapshot to Redis so the web process can report it.
 *
 * The browser only lives inside the `mtms-worker` process, so `mtms-web` cannot
 * inspect it in-process. The snapshot has a short TTL: if the worker dies, the
 * key expires on its own instead of leaving a stale "healthy" reading behind.
 *
 * Exported so the worker can refresh it on its heartbeat; otherwise the key
 * would expire during idle gaps between scrapes.
 */
export const publishBrowserSnapshot = async () => {
    if (!globalBrowser) {
        await redis.del(WORKER_BROWSER_KEY).catch(() => {});
        return;
    }
    const snapshot: WorkerBrowserSnapshot = {
        pid: globalServer?.process()?.pid ?? null,
        contexts: globalBrowser.contexts().length,
        connected: globalBrowser.isConnected(),
        updatedAt: Date.now(),
    };
    await redis
        .set(WORKER_BROWSER_KEY, JSON.stringify(snapshot), 'EX', WORKER_BROWSER_TTL_SECONDS)
        .catch((err: unknown) => {
            actionLogger.warn('[BROWSER] Gagal publish snapshot browser ke Redis:', {
                error: err instanceof Error ? err.message : String(err),
            });
        });
};

export async function closeBrowser(force = false, options?: { preserveLeases?: boolean }) {
    if (!force && activeOperationsCount > 0) {
        actionLogger.info(
            `[BROWSER] closeBrowser ditangguhkan karena masih ada ${activeOperationsCount} operasi aktif berjalan.`
        );
        return;
    }

    if (idleCloseTimer) {
        clearTimeout(idleCloseTimer);
        idleCloseTimer = null;
    }

    const pid = globalServer?.process()?.pid ?? null;
    if (globalBrowser) {
        await withPromiseTimeout(
            globalBrowser.close(),
            PLAYWRIGHT_CLOSE_TIMEOUT_MS,
            'browser.close'
        ).catch(() => {});
        globalBrowser = null;
    }
    if (globalServer) {
        // `server.kill()` terminates the Chromium process tree, including any
        // renderer/zygote children that outlived their context.
        await withPromiseTimeout(
            globalServer.kill(),
            PLAYWRIGHT_CLOSE_TIMEOUT_MS,
            'server.kill'
        ).catch(() => {});
        globalServer = null;
    }

    // On Linux/Unix, ensure any remaining child processes of Chromium (including Zygote & renderers) are reaped
    if (typeof pid === 'number' && pid > 0) {
        await killProcessTree(pid);
    }

    if (force && !options?.preserveLeases) {
        activeOperationsCount = 0;
        oldestActiveLeaseAt = null;
    }
    lastLeaseActivityAt = Date.now();
    browserLastLaunched = 0;
    await redis.del(WORKER_BROWSER_KEY).catch(() => {});
    actionLogger.info(`[BROWSER] Browser ditutup (pid=${pid ?? 'unknown'}, force=${force}).`);
}

export async function getBrowserInstance(): Promise<Browser> {
    // Anti-race condition: always await an in-flight launch/restart before inspecting globalBrowser
    if (launchPromise) {
        return launchPromise;
    }

    const now = Date.now();
    // Never force-restart a connected browser mid-scrape while active operation leases exist.
    const isStale =
        activeOperationsCount === 0 &&
        browserLastLaunched > 0 &&
        now - browserLastLaunched > BROWSER_MAX_AGE_MS;
    const needsReconnect = !globalBrowser?.isConnected() || isStale;

    if (!needsReconnect && globalBrowser) {
        return globalBrowser;
    }

    const chromiumLaunchArgs = [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-background-networking',
        '--disable-extensions',
        '--disable-sync',
        '--metrics-recording-only',
        // Prevent Chromium from spawning a crash-handler / breakpad child
        // process that survives the browser and shows up as an orphan.
        '--disable-crash-reporter',
        '--disable-breakpad',
        '--no-first-run',
        '--no-default-browser-check',
        '--renderer-process-limit=4',
    ];

    launchPromise = (async () => {
        try {
            // Preserve leases acquired by concurrent callers joining while reconnect is in flight.
            await closeBrowser(true, { preserveLeases: true });
            // `launchServer` (not `launch`) because only the server handle exposes the
            // spawned Chromium PID. The PID is required to reap the process tree on
            // shutdown — without it we would need a broad `pkill`, which would also
            // kill Chromium instances owned by other services on the same host.
            try {
                globalServer = await withPromiseTimeout(
                    chromium.launchServer({
                        headless: true,
                        args: chromiumLaunchArgs,
                    }),
                    PLAYWRIGHT_LAUNCH_TIMEOUT_MS,
                    'chromium.launchServer'
                );
                globalBrowser = await withPromiseTimeout(
                    chromium.connect(globalServer.wsEndpoint()),
                    PLAYWRIGHT_PROTOCOL_TIMEOUT_MS,
                    'chromium.connect'
                );
            } catch (serverErr) {
                const failedServer = globalServer;
                const failedPid = failedServer?.process()?.pid ?? null;
                globalServer = null;
                if (failedServer) {
                    await withPromiseTimeout(
                        failedServer.kill(),
                        PLAYWRIGHT_CLOSE_TIMEOUT_MS,
                        'failedServer.kill'
                    ).catch(() => {});
                }
                if (typeof failedPid === 'number' && failedPid > 0) {
                    await killProcessTree(failedPid);
                }

                actionLogger.warn(
                    '[BROWSER] launchServer/connect gagal, fallback ke chromium.launch() via pipe',
                    {
                        error: serverErr instanceof Error ? serverErr.message : String(serverErr),
                    }
                );
                globalBrowser = await withPromiseTimeout(
                    chromium.launch({
                        headless: true,
                        args: chromiumLaunchArgs,
                    }),
                    PLAYWRIGHT_LAUNCH_TIMEOUT_MS,
                    'chromium.launch'
                );
            }

            browserLastLaunched = Date.now();
            actionLogger.info(
                `[BROWSER] Chromium baru dijalankan (pid=${globalServer?.process()?.pid ?? 'pipe'}).`
            );

            if (idleCloseTimer) {
                clearTimeout(idleCloseTimer);
                idleCloseTimer = null;
            }

            await publishBrowserSnapshot();
            return globalBrowser;
        } finally {
            launchPromise = null;
        }
    })();

    const browser = await launchPromise;
    if (!browser) {
        throw new Error('Gagal menjalankan browser Chromium untuk scraping Lensa.');
    }

    // Leak detection: force-close contexts that outlived their scrape.
    const contexts = browser.contexts();
    if (contexts.length > MAX_OPEN_CONTEXTS) {
        actionLogger.warn(
            `[BROWSER-LEAK] ${contexts.length} contexts open (max ${MAX_OPEN_CONTEXTS}). Menutup yang tertinggal.`
        );
        await Promise.allSettled(contexts.slice(0, -5).map((ctx) => ctx.close()));
    }

    return browser;
}

// Graceful shutdown — Chromium headless process is reaped on SIGTERM/SIGINT.
process.on('SIGTERM', async () => {
    await closeBrowser();
    process.exit(0);
});
process.on('SIGINT', async () => {
    await closeBrowser();
    process.exit(0);
});

/**
 * Internal — returns browser health snapshot for health-check endpoints.
 * Safe to expose via GET handler (read-only, no mutation).
 */
export function getLensaBrowserHealth() {
    return {
        connected: globalBrowser?.isConnected() ?? false,
        launchedAt: browserLastLaunched || null,
        pid: globalServer?.process()?.pid ?? null,
        contexts: globalBrowser?.contexts().length ?? 0,
        activeOperations: activeOperationsCount,
        oldestActiveLeaseAt,
        lastLeaseActivityAt: lastLeaseActivityAt || null,
        stale:
            browserLastLaunched > 0 ? Date.now() - browserLastLaunched > BROWSER_MAX_AGE_MS : true,
    };
}

import { parseLensaDate } from './lensa-wo-helpers';

export { parseLensaDate };

/**
 * Parser tanggal untuk OUT Lensa.
 * Endpoint OUT mengirim tgl_entry dalam format "yyyy-MM-dd" (opsional bagian waktu),
 * berbeda dari WO yang memakai "dd/MM/yyyy".
 * Fallback ke parseLensaDate() jika format ternyata dd/MM/yyyy.
 */
export function parseOutLensaDate(dateStr: string | null | undefined): Date | null {
    if (!dateStr) return null;
    try {
        const datePart = dateStr.split(' ')[0];
        const isoParsed = parse(datePart, 'yyyy-MM-dd', new Date());
        if (!Number.isNaN(isoParsed.getTime())) return isoParsed;
        return parseLensaDate(dateStr);
    } catch (_e) {
        return null;
    }
}

export const LENSA_URL = (process.env.LENSA_URL || '').replace(/\/+$/, '');
const SESSION_TTL = 60 * 60 * 2;
const MAX_RETRIES = 3;

interface ActiveLoginLock {
    digest: string;
    promise: Promise<void>;
}

// Mutex in-memory untuk mencegah session stampede (multiple concurrent login form submissions)
const loginLocks = new Map<string, ActiveLoginLock>();

export type LensaPage = Page;
export type LensaPerformLogin = (targetPage?: Page) => Promise<void>;
export type LensaSafeGoto = (url: string) => Promise<void>;

export interface LensaResponse {
    status?: boolean;
    data?: Array<Record<string, unknown>>;
    pagination?: { current_page?: number; last_page?: number; per_page?: number; total?: number };
}

export interface LensaCookieEntry {
    name: string;
    value: string;
    domain?: string;
    path?: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: 'Strict' | 'Lax' | 'None';
}

export async function getCachedLensaCookies(username: string): Promise<LensaCookieEntry[] | null> {
    const clean = username.trim();
    if (!clean || typeof (redis as { get?: unknown })?.get !== 'function') return null;
    try {
        const raw = await redis.get(`${LENSA_SESSION_KEY_PREFIX}${clean}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed) || parsed.length === 0) return null;
        return parsed.filter((c): c is LensaCookieEntry =>
            Boolean(c && typeof c === 'object' && 'name' in c && 'value' in c)
        );
    } catch {
        return null;
    }
}

export async function saveCachedLensaCookies(
    username: string,
    cookies: LensaCookieEntry[]
): Promise<void> {
    const clean = username.trim();
    if (!clean || cookies.length === 0 || typeof (redis as { set?: unknown })?.set !== 'function') {
        return;
    }
    await redis
        .set(`${LENSA_SESSION_KEY_PREFIX}${clean}`, JSON.stringify(cookies), 'EX', SESSION_TTL)
        .catch(() => {});
}

const SESSION_COOKIE_NAME_RE = /(?:session|laravel|xsrf|auth|sso|jwt|sid)/i;

export function hasExpiringLensaSessionCookie(
    cookies: LensaCookieEntry[] | null | undefined,
    bufferMs: number = 5 * 60 * 1000
): boolean {
    if (!cookies || cookies.length === 0) return true;
    const nowSecWithBuffer = (Date.now() + bufferMs) / 1000;
    const sessionCookies = cookies.filter((c) => SESSION_COOKIE_NAME_RE.test(c.name));
    const targetCookies = sessionCookies.length > 0 ? sessionCookies : cookies;
    return targetCookies.some(
        (c) =>
            typeof c.expires === 'number' &&
            Number.isFinite(c.expires) &&
            c.expires > 0 &&
            c.expires <= nowSecWithBuffer
    );
}

export async function clearCachedLensaCookies(username: string): Promise<void> {
    const clean = username.trim();
    if (!clean || typeof (redis as { del?: unknown })?.del !== 'function') return;
    await redis.del(`${LENSA_SESSION_KEY_PREFIX}${clean}`).catch(() => {});
}

export function mergeRefreshedLensaCookies(
    original: LensaCookieEntry[],
    updates?: Array<{
        name: string;
        value: string;
        domain?: string;
        path?: string;
        expires?: number;
    }>
): LensaCookieEntry[] {
    if (!updates || updates.length === 0) return original;
    const byName = new Map(original.map((c) => [c.name, c]));
    for (const u of updates) {
        if (!u.name) continue;
        const prev = byName.get(u.name);
        const valueChanged = !prev || prev.value !== u.value;
        byName.set(u.name, {
            name: u.name,
            value: u.value,
            domain: u.domain ?? prev?.domain ?? 'lensa-inventory.telkomakses.co.id',
            path: u.path ?? prev?.path ?? '/',
            // Never retain an expiring timestamp from the old value once Lensa rotated the cookie.
            expires: u.expires ?? (valueChanged ? -1 : (prev?.expires ?? -1)),
            httpOnly: prev?.httpOnly ?? false,
            secure: prev?.secure ?? true,
            sameSite: prev?.sameSite ?? 'Lax',
        });
    }
    return Array.from(byName.values());
}

async function extractLoginPageErrorText(page: Page): Promise<string> {
    try {
        return await withPromiseTimeout(
            page.evaluate(() => {
                const selectors = [
                    '.swal2-html-container',
                    '#swal2-html-container',
                    '.alert-danger',
                    '.alert',
                    '.invalid-feedback',
                    '[role="alert"]',
                    '.text-danger',
                ];
                const chunks: string[] = [];
                for (const sel of selectors) {
                    for (const el of Array.from(document.querySelectorAll(sel))) {
                        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
                        if (text && !chunks.includes(text)) {
                            chunks.push(text);
                        }
                    }
                }
                if (chunks.length > 0) {
                    return chunks.join(' | ').slice(0, 260);
                }
                const lines = (document.body?.innerText || '')
                    .split('\n')
                    .map((l) => l.trim())
                    .filter(Boolean);
                const matched = lines.find((line) =>
                    /terkunci|locked|salah|invalid|tidak\s*(?:cocok|sesuai|benar|valid)|gagal|update di sso/i.test(
                        line
                    )
                );
                return matched ? matched.slice(0, 260) : '';
            }),
            PLAYWRIGHT_EVAL_TIMEOUT_MS,
            'page.evaluate(loginErrorText)'
        );
    } catch {
        return '';
    }
}

async function loginLensaViaContext(
    page: Page,
    context: Awaited<ReturnType<Browser['newContext']>>,
    _sessionKey: string,
    username: string,
    password: string
): Promise<LensaCookieEntry[]> {
    const cleanUser = username.trim();
    await assertCanAttemptLensaLogin(cleanUser, password);

    const gotoResp = await page.goto(`${LENSA_URL}/login`, {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
    });
    if (gotoResp && gotoResp.status() >= 500) {
        throw new LensaAuthError(
            'LENSA_LOGIN_PAGE_ERROR',
            cleanUser,
            `Halaman login Lensa mengembalikan HTTP ${gotoResp.status()}.`
        );
    }

    if (!page.url().toLowerCase().includes('login')) {
        const freshCookies = (await withPromiseTimeout(
            context.cookies(),
            PLAYWRIGHT_EVAL_TIMEOUT_MS,
            'context.cookies'
        )) as LensaCookieEntry[];
        await saveCachedLensaCookies(cleanUser, freshCookies);
        return freshCookies;
    }

    const userSelector = 'input[name="nik"], input[name="username"], input[type="text"]';
    const passSelector = 'input[name="password"], input[type="password"]';
    const hasForm = await page
        .waitForSelector(userSelector, {
            timeout: 15000,
        })
        .then(() => true)
        .catch(() => false);

    if (!hasForm) {
        throw new LensaAuthError(
            'LENSA_LOGIN_PAGE_ERROR',
            cleanUser,
            'Form login Lensa tidak ditemukan (halaman gagal dimuat).'
        );
    }

    await page.fill(userSelector, cleanUser);
    await page.fill(passSelector, password);

    const postRespPromise = page
        .waitForResponse(
            (r) => r.request().method() === 'POST' && r.url().toLowerCase().includes('login'),
            { timeout: 15000 }
        )
        .catch(() => null);

    await page.click('button[type="submit"]');

    await Promise.race([
        page.waitForURL((u) => !u.pathname.toLowerCase().includes('login'), { timeout: 15000 }),
        page.waitForSelector(
            '.alert, .alert-danger, .invalid-feedback, .swal2-html-container, [role="alert"]',
            { timeout: 15000 }
        ),
    ]).catch(() => null);
    await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => null);

    const postResp = await postRespPromise;
    if (postResp && postResp.status() >= 500) {
        throw new LensaAuthError(
            'LENSA_LOGIN_PAGE_ERROR',
            cleanUser,
            `Server Lensa/SSO mengembalikan HTTP ${postResp.status()} saat submit login.`
        );
    }

    if (page.url().toLowerCase().includes('login')) {
        const detailText = await extractLoginPageErrorText(page);
        const code = classifyLensaLoginFailure(detailText);
        const message = detailText
            ? code === 'LENSA_ACCOUNT_LOCKED'
                ? `Akun Lensa [${cleanUser}] terkunci di SSO: ${detailText}`
                : `Login Lensa [${cleanUser}] ditolak: ${detailText}`
            : `Gagal login ke sistem Lensa [${cleanUser}] (masih tertahan di halaman login).`;

        await recordLensaAuthFailure({
            username: cleanUser,
            password,
            code,
            message,
        });
        await persistLensaAuthErrorSafe({
            username: cleanUser,
            password,
            code,
            message,
        });

        throw new LensaAuthError(
            code,
            cleanUser,
            message,
            computeLensaCredentialDigest(cleanUser, password)
        );
    }

    await recordLensaAuthSuccess(cleanUser, password);
    await clearLensaAuthErrorSafe({ username: cleanUser, password });
    const freshCookies = (await withPromiseTimeout(
        context.cookies(),
        PLAYWRIGHT_EVAL_TIMEOUT_MS,
        'context.cookies'
    )) as LensaCookieEntry[];
    await saveCachedLensaCookies(cleanUser, freshCookies);
    return freshCookies;
}

/**
 * Memastikan cookie sesi Lensa untuk `username` tersedia di Redis.
 * Jika belum ada atau `forceRefresh=true`, MTMS login satu kali (single-flight lock per NIK)
 * via Playwright headless lalu menutup context sementara tersebut tanpa menahannya di RAM.
 */
export async function ensureLensaSessionCookies(
    username: string,
    password: string,
    options?: { forceRefresh?: boolean }
): Promise<LensaCookieEntry[]> {
    const cleanUser = username.trim();
    if (!cleanUser || !password) {
        throw new LensaAuthError(
            'LENSA_INVALID_CREDENTIALS',
            cleanUser,
            'Username dan password Lensa wajib diisi untuk autentikasi.'
        );
    }

    await assertCanAttemptLensaLogin(cleanUser, password);

    if (options?.forceRefresh) {
        await clearCachedLensaCookies(cleanUser);
    } else {
        const cached = await getCachedLensaCookies(cleanUser);
        if (cached && cached.length > 0 && !hasExpiringLensaSessionCookie(cached)) {
            return cached;
        }
    }

    const myDigest = computeLensaCredentialDigest(cleanUser, password);
    const sessionKey = `${LENSA_SESSION_KEY_PREFIX}${cleanUser}`;
    const activeLock = loginLocks.get(cleanUser);
    if (activeLock) {
        try {
            await activeLock.promise;
            const fresh = await getCachedLensaCookies(cleanUser);
            if (fresh && fresh.length > 0) {
                return fresh;
            }
        } catch (lockErr) {
            if (
                isLensaAccountLockedError(lockErr) ||
                (isLensaAuthError(lockErr) && activeLock.digest === myDigest)
            ) {
                throw lockErr;
            }
        }
        await assertCanAttemptLensaLogin(cleanUser, password);
    }

    const executeLogin = (async () => {
        acquireBrowserLease();
        let context: Awaited<ReturnType<Browser['newContext']>> | null = null;
        try {
            const browser = await getBrowserInstance();
            context = await withPromiseTimeout(
                browser.newContext(),
                PLAYWRIGHT_PROTOCOL_TIMEOUT_MS,
                'browser.newContext(login)'
            );
            const page = await withPromiseTimeout(
                context.newPage(),
                PLAYWRIGHT_PROTOCOL_TIMEOUT_MS,
                'context.newPage(login)'
            );
            await withPromiseTimeout(
                loginLensaViaContext(page, context, sessionKey, cleanUser, password),
                LENSA_LOGIN_TOTAL_TIMEOUT_MS,
                `loginLensaViaContext(${cleanUser})`
            );
        } finally {
            if (context) {
                await withPromiseTimeout(
                    context.close(),
                    PLAYWRIGHT_CLOSE_TIMEOUT_MS,
                    'context.close(login)'
                ).catch(() => {});
            }
            releaseBrowserLease();
            loginLocks.delete(cleanUser);
        }
    })();

    loginLocks.set(cleanUser, { digest: myDigest, promise: executeLogin });
    await executeLogin;

    const cookies = await getCachedLensaCookies(cleanUser);
    if (!cookies || cookies.length === 0) {
        throw new Error(`Cookie sesi Lensa untuk ${cleanUser} kosong setelah login.`);
    }
    return cookies;
}

export async function setupContext(username: string, password: string) {
    const cleanUser = username.trim();
    await assertCanAttemptLensaLogin(cleanUser, password);

    acquireBrowserLease();
    let leaseReleased = false;
    const releaseOnce = () => {
        if (!leaseReleased) {
            leaseReleased = true;
            releaseBrowserLease();
        }
    };

    try {
        const browser = await getBrowserInstance();
        const context = await withPromiseTimeout(
            browser.newContext(),
            PLAYWRIGHT_PROTOCOL_TIMEOUT_MS,
            'browser.newContext(setup)'
        );

        // Hook context.close with hard timeout so frozen renderers never deadlock lease release
        const originalClose = context.close.bind(context);
        context.close = async () => {
            try {
                await withPromiseTimeout(
                    originalClose(),
                    PLAYWRIGHT_CLOSE_TIMEOUT_MS,
                    'context.close(setup)'
                ).catch(() => {});
            } finally {
                releaseOnce();
            }
        };

        const sessionKey = `${LENSA_SESSION_KEY_PREFIX}${cleanUser}`;
        const cachedCookies = await getCachedLensaCookies(cleanUser);
        let isAuthenticated = false;

        if (
            cachedCookies &&
            cachedCookies.length > 0 &&
            !hasExpiringLensaSessionCookie(cachedCookies)
        ) {
            try {
                await withPromiseTimeout(
                    context.addCookies(cachedCookies),
                    PLAYWRIGHT_EVAL_TIMEOUT_MS,
                    'context.addCookies'
                );
                isAuthenticated = true;
            } catch (_parseErr) {
                isAuthenticated = false;
            }
        }

        const page = await withPromiseTimeout(
            context.newPage(),
            PLAYWRIGHT_PROTOCOL_TIMEOUT_MS,
            'context.newPage(setup)'
        );

        const safeGoto = async (url: string, retries = 2) => {
            for (let i = 0; i <= retries; i++) {
                try {
                    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
                    return;
                } catch (error: unknown) {
                    if (i === retries) throw error;
                    actionLogger.info(`Nav to ${url} failed, retrying... (${i + 1}/${retries})`, {
                        error: error instanceof Error ? error.message : String(error),
                    });
                    await page.waitForTimeout(1000 * (i + 1));
                }
            }
        };

        const myDigest = computeLensaCredentialDigest(cleanUser, password);
        const performLogin: LensaPerformLogin = async (targetPage?: Page) => {
            // Cek apakah login untuk username ini sedang berjalan oleh worker lain
            const activeLock = loginLocks.get(cleanUser);
            if (activeLock) {
                try {
                    await activeLock.promise;
                    const freshCookies = await getCachedLensaCookies(cleanUser);
                    if (freshCookies && freshCookies.length > 0) {
                        await context.addCookies(freshCookies);
                        return;
                    }
                } catch (lockErr) {
                    if (
                        isLensaAccountLockedError(lockErr) ||
                        (isLensaAuthError(lockErr) && activeLock.digest === myDigest)
                    ) {
                        throw lockErr;
                    }
                }
            }

            await assertCanAttemptLensaLogin(cleanUser, password);

            const executeLogin = (async () => {
                let activePage: Page;
                let shouldCloseActivePage = false;

                // Prioritaskan targetPage jika aktif, lalu page context awal, atau buat page baru sementara jika sudah tertutup
                if (targetPage && !targetPage.isClosed()) {
                    activePage = targetPage;
                } else if (page.isClosed()) {
                    activePage = await context.newPage();
                    shouldCloseActivePage = true;
                } else {
                    activePage = page;
                }

                try {
                    await withPromiseTimeout(
                        loginLensaViaContext(activePage, context, sessionKey, cleanUser, password),
                        LENSA_LOGIN_TOTAL_TIMEOUT_MS,
                        `performLogin(${cleanUser})`
                    );
                } finally {
                    if (shouldCloseActivePage) {
                        await withPromiseTimeout(
                            activePage.close(),
                            PLAYWRIGHT_CLOSE_TIMEOUT_MS,
                            'activePage.close'
                        ).catch(() => {});
                    }
                    loginLocks.delete(cleanUser);
                }
            })();

            loginLocks.set(cleanUser, { digest: myDigest, promise: executeLogin });
            await executeLogin;
        };

        if (!isAuthenticated) {
            try {
                await performLogin(page);
            } catch (loginErr) {
                await clearCachedLensaCookies(cleanUser);
                await context.close().catch(() => {});
                throw loginErr;
            }
        }

        return { context, page, safeGoto, sessionKey, performLogin };
    } catch (err) {
        releaseOnce();
        throw err;
    }
}

/**
 * Concurrency Limiter Pool (Async Pool)
 */
export async function asyncPool<T, R>(
    poolLimit: number,
    array: T[],
    iteratorFn: (item: T) => Promise<R>
): Promise<R[]> {
    const ret: Promise<R>[] = [];
    const executing: Promise<void>[] = [];
    for (const item of array) {
        const p = Promise.resolve().then(() => iteratorFn(item));
        ret.push(p);

        if (poolLimit <= array.length) {
            const e: Promise<void> = p.then(() => {
                executing.splice(executing.indexOf(e), 1);
            });
            executing.push(e);
            if (executing.length >= poolLimit) {
                await Promise.race(executing);
            }
        }
    }
    return Promise.all(ret);
}

export async function fetchPageJSON(
    page: LensaPage,
    url: string,
    performLogin: LensaPerformLogin,
    safeGoto: LensaSafeGoto,
    options?: { throwOnFailure?: boolean }
): Promise<LensaResponse> {
    let sessionRefreshed = false;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        touchBrowserLeaseActivity();
        try {
            // 1. Eksekusi cepat melalui context.request (APIRequestContext)
            // Memanfaatkan session cookies yang sudah tersimpan tanpa overhead parsing DOM & CSS
            const resp = await page.request.get(url, {
                headers: {
                    Accept: 'application/json, text/plain, */*',
                },
                timeout: 30000,
            });

            const status = resp.status();
            const text = await resp.text();

            const hasLoginHtml =
                text.includes('name="username"') ||
                text.includes('name="nik"') ||
                text.includes('/post-alista-login') ||
                (text.includes('<html') && text.includes('login'));
            const isLoginRedirect = status === 401 || status === 403 || hasLoginHtml;

            if (isLoginRedirect) {
                if (sessionRefreshed) {
                    if (status === 403 && !hasLoginHtml) {
                        throw new Error(`HTTP 403 saat mengambil ${url}`);
                    }
                    throw new LensaAuthError(
                        'LENSA_AUTH_COOLDOWN',
                        '',
                        `Sesi Lensa masih ditolak setelah relogin pada ${url}.`
                    );
                }
                sessionRefreshed = true;
                actionLogger.warn(
                    `[fetchPageJSON] Sesi expired terdeteksi pada ${url} (status: ${status}), relogin ulang 1x...`
                );
                await performLogin(page);
                await page.waitForTimeout(1000 * attempt);
                continue;
            }

            if (!resp.ok()) {
                throw new Error(`HTTP ${status}: ${text.slice(0, 150)}`);
            }

            try {
                const parsed = JSON.parse(text || '{}') as LensaResponse;
                const itemCount = parsed?.data?.length ?? 0;
                const lastPage = parsed?.pagination?.last_page ?? '?';
                actionLogger.info(
                    `   [fetchPageJSON] OK data=${itemCount} last_page=${lastPage} url=${url.slice(-90)}`
                );
                return parsed;
            } catch (jsonErr) {
                throw new Error(
                    `JSON.parse error: ${jsonErr instanceof Error ? jsonErr.message : String(jsonErr)}`
                );
            }
        } catch (err) {
            const isDefinitiveForbidden =
                err instanceof Error && err.message.startsWith('HTTP 403 saat mengambil ');
            if (isLensaAuthError(err)) {
                throw err;
            }
            if (isDefinitiveForbidden) {
                actionLogger.error(`${err.message} (ditolak meski sesi telah di-refresh).`);
                if (options?.throwOnFailure) {
                    throw err;
                }
                return {};
            }
            actionLogger.info(
                `[fetchPageJSON] Request error attempt ${attempt}/${MAX_RETRIES} for ${url}: ${
                    err instanceof Error ? err.message : String(err)
                }`
            );

            // Pada attempt terakhir, jika APIRequestContext gagal, coba fallback navigasi browser penuh
            if (attempt === MAX_RETRIES) {
                try {
                    actionLogger.info(`[fetchPageJSON] Fallback ke safeGoto untuk ${url}`);
                    await safeGoto(url);

                    if (page.url().includes('login')) {
                        await performLogin(page);
                        await safeGoto(url);
                    }

                    const body = await withPromiseTimeout(
                        page.evaluate(
                            () => document.body.innerText || document.body.textContent || ''
                        ),
                        PLAYWRIGHT_EVAL_TIMEOUT_MS,
                        'page.evaluate(fetchPageJSON)'
                    );
                    const parsed = JSON.parse(body || '{}') as LensaResponse;
                    return parsed;
                } catch (fallbackErr) {
                    if (isLensaAuthError(fallbackErr)) {
                        throw fallbackErr;
                    }
                    actionLogger.error(
                        `Max retries (${MAX_RETRIES}) reached for ${url}. — ${
                            fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
                        }`
                    );
                    if (options?.throwOnFailure) {
                        throw fallbackErr instanceof Error
                            ? fallbackErr
                            : new Error(String(fallbackErr));
                    }
                    return {};
                }
            }

            await page.waitForTimeout(1000 * attempt);
        }
    }
    return {};
}
