import crypto from 'node:crypto';
import { pool } from '@/lib/db/db';
import { errors } from '@/lib/errors';
import { securityLogger } from '@/lib/logger';
import { redis } from '@/lib/redis';
import {
    SESSION_ABSOLUTE_MAX_AGE_SECONDS,
    SESSION_IDLE_TIMEOUT_SECONDS,
} from '@/lib/session-lifetime';
import { type AuthEventType, logAuthEvent } from './auth-audit.service';

export type OsFamily = 'Windows' | 'macOS' | 'Linux' | 'Android' | 'iOS' | 'Unknown';
export type BrowserFamily = 'Chrome' | 'Safari' | 'Firefox' | 'Edge' | 'Automated' | 'Unknown';

export interface SessionBaseline {
    sessionId: string;
    userId: string;
    nik: string;
    initialIp: string;
    currentIp: string;
    country: string;
    browserFamily: BrowserFamily;
    osFamily: OsFamily;
    deviceFingerprint?: string;
    deviceFingerprintHash?: string;
    createdAt: number;
    lastSeenAt: number;
    lastRotatedAt?: number;
    idleExpiresAt?: number;
    absoluteExpiresAt?: number;
}

export interface NetworkContext {
    ipAddress: string;
    country: string;
    userAgent: string;
}

const BASELINE_KEY_PREFIX = 'auth:session-baseline:';
const BASELINE_TTL_SECONDS = SESSION_ABSOLUTE_MAX_AGE_SECONDS; // 10 hours (36000s), aligned with session lifetime
const IDLE_TIMEOUT_MS = SESSION_IDLE_TIMEOUT_SECONDS * 1000;
const ABSOLUTE_MAX_AGE_MS = SESSION_ABSOLUTE_MAX_AGE_SECONDS * 1000;
const BASELINE_SLIDE_WRITE_INTERVAL_MS = 60_000;
const IMPOSSIBLE_TRAVEL_MAX_DELTA_MS = 2 * 60 * 60 * 1000; // 2 hours

export function hashDeviceFingerprint(fingerprint: string): string {
    return crypto.createHash('sha256').update(fingerprint.trim()).digest('hex');
}

function isTimingSafeEqualHex(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function computeRemainingBaselineTtlSeconds(baseline: SessionBaseline, now: number): number {
    const absDeadline =
        typeof baseline.absoluteExpiresAt === 'number'
            ? baseline.absoluteExpiresAt
            : baseline.createdAt + ABSOLUTE_MAX_AGE_MS;
    const remainingWithAuditBuffer = Math.ceil((absDeadline - now) / 1000) + 300;
    return Math.max(300, Math.min(BASELINE_TTL_SECONDS + 300, remainingWithAuditBuffer));
}

function resolveAuditEventType(anomalyType: unknown): AuthEventType {
    switch (anomalyType) {
        case 'IMPOSSIBLE_TRAVEL':
            return 'SESSION_IMPOSSIBLE_TRAVEL';
        case 'SESSION_IDLE_EXPIRED':
            return 'SESSION_IDLE_EXPIRED';
        case 'SESSION_TOKEN_REUSE_DETECTED':
            return 'SESSION_TOKEN_REUSE_DETECTED';
        case 'SESSION_ABSOLUTE_EXPIRED':
            return 'LOGOUT_TIMEOUT';
        default:
            return 'SESSION_HIJACK_DETECTED';
    }
}

export async function getSessionBaseline(sessionId: string): Promise<SessionBaseline | null> {
    if (!sessionId) return null;
    try {
        const raw = await redis.get(`${BASELINE_KEY_PREFIX}${sessionId}`);
        if (!raw) return null;
        return JSON.parse(raw) as SessionBaseline;
    } catch {
        return null;
    }
}

/**
 * Extracts network and client context from incoming request headers.
 * Uses Cloudflare edge headers (cf-connecting-ip, cf-ipcountry) sanitized by Caddy reverse proxy.
 */
export function extractNetworkContext(headers: Headers): NetworkContext {
    const ipAddress =
        headers.get('cf-connecting-ip') ||
        headers.get('x-real-ip') ||
        headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
        '127.0.0.1';

    const country = (headers.get('cf-ipcountry') || 'UNKNOWN').trim().toUpperCase();
    const userAgent = headers.get('user-agent') || 'Unknown';

    return { ipAddress, country, userAgent };
}

/**
 * Deterministic parser for User-Agent into high-level OS and Browser families.
 * Immune to minor browser version updates (e.g. Chrome 120 -> 121),
 * but detects cross-device or automated script jumps.
 */
export function parseUserAgentFamilies(ua: string): {
    osFamily: OsFamily;
    browserFamily: BrowserFamily;
} {
    const lower = ua.toLowerCase();

    // 1. Detect Automation / CLI tools / Scrapers
    if (
        lower.includes('curl/') ||
        lower.includes('python') ||
        lower.includes('postman') ||
        lower.includes('wget/') ||
        lower.includes('go-http-client') ||
        lower.includes('insomnia/') ||
        lower.includes('httpie/')
    ) {
        return { osFamily: 'Linux', browserFamily: 'Automated' };
    }

    // 2. Detect OS Family (Order matters: Mobile platforms checked before desktop)
    let osFamily: OsFamily = 'Unknown';
    if (lower.includes('android')) {
        osFamily = 'Android';
    } else if (lower.includes('iphone') || lower.includes('ipad') || lower.includes('ipod')) {
        osFamily = 'iOS';
    } else if (lower.includes('windows nt')) {
        osFamily = 'Windows';
    } else if (lower.includes('macintosh') || lower.includes('mac os x')) {
        osFamily = 'macOS';
    } else if (lower.includes('linux')) {
        osFamily = 'Linux';
    }

    // 3. Detect Browser Family (Order matters: Edge before Chrome, Chrome before Safari)
    let browserFamily: BrowserFamily = 'Unknown';
    if (lower.includes('edg/') || lower.includes('edge/')) {
        browserFamily = 'Edge';
    } else if (lower.includes('chrome/') || lower.includes('crios/')) {
        browserFamily = 'Chrome';
    } else if (lower.includes('firefox/') || lower.includes('fxios/')) {
        browserFamily = 'Firefox';
    } else if (lower.includes('safari/') && !lower.includes('chrome/')) {
        browserFamily = 'Safari';
    }

    return { osFamily, browserFamily };
}

/**
 * Stores session baseline in Redis upon initial sign-in / session creation.
 */
export async function recordSessionBaseline(
    sessionId: string,
    params: {
        userId: string;
        nik: string;
        headers: Headers;
        deviceFingerprint?: string;
        absoluteExpiresAtMs?: number;
    }
): Promise<void> {
    try {
        const net = extractNetworkContext(params.headers);
        const { osFamily, browserFamily } = parseUserAgentFamilies(net.userAgent);
        const now = Date.now();
        const defaultAbsoluteExpiry = now + ABSOLUTE_MAX_AGE_MS;
        const absoluteExpiresAt =
            typeof params.absoluteExpiresAtMs === 'number' && params.absoluteExpiresAtMs > now
                ? Math.min(params.absoluteExpiresAtMs, defaultAbsoluteExpiry)
                : defaultAbsoluteExpiry;
        const idleExpiresAt = Math.min(now + IDLE_TIMEOUT_MS, absoluteExpiresAt);
        const trimmedFingerprint = params.deviceFingerprint?.trim();

        const baseline: SessionBaseline = {
            sessionId,
            userId: params.userId,
            nik: params.nik,
            initialIp: net.ipAddress,
            currentIp: net.ipAddress,
            country: net.country,
            browserFamily,
            osFamily,
            deviceFingerprint: trimmedFingerprint ? '[BOUND]' : undefined,
            deviceFingerprintHash: trimmedFingerprint
                ? hashDeviceFingerprint(trimmedFingerprint)
                : undefined,
            createdAt: now,
            lastSeenAt: now,
            lastRotatedAt: now,
            idleExpiresAt,
            absoluteExpiresAt,
        };

        const key = `${BASELINE_KEY_PREFIX}${sessionId}`;
        await redis.set(key, JSON.stringify(baseline), 'EX', BASELINE_TTL_SECONDS);
    } catch (error) {
        securityLogger.warn(
            'Failed to record session baseline in Redis',
            error instanceof Error ? error : new Error(String(error)),
            { sessionId, userId: params.userId }
        );
    }
}

/**
 * Binds client device fingerprint hash into Redis session baseline once after MFA/login.
 * Rejects binding silently without overwriting if a different fingerprint was already bound.
 */
export async function bindDeviceFingerprintToSessionBaseline(
    sessionId: string,
    deviceFingerprint: string
): Promise<{ bound: boolean; mismatch?: boolean }> {
    const trimmed = deviceFingerprint.trim();
    if (!sessionId || !trimmed) {
        return { bound: false };
    }

    const key = `${BASELINE_KEY_PREFIX}${sessionId}`;
    try {
        const raw = await redis.get(key);
        if (!raw) {
            return { bound: false };
        }

        const baseline = JSON.parse(raw) as SessionBaseline;
        const incomingHash = hashDeviceFingerprint(trimmed);
        const now = Date.now();

        if (baseline.deviceFingerprintHash) {
            if (!isTimingSafeEqualHex(baseline.deviceFingerprintHash, incomingHash)) {
                securityLogger.warn(
                    'Attempted to bind mismatched device fingerprint to existing session baseline',
                    undefined,
                    { sessionId, userId: baseline.userId }
                );
                return { bound: false, mismatch: true };
            }
            return { bound: true };
        }

        const absDeadline =
            typeof baseline.absoluteExpiresAt === 'number'
                ? baseline.absoluteExpiresAt
                : baseline.createdAt + ABSOLUTE_MAX_AGE_MS;

        baseline.deviceFingerprint = '[BOUND]';
        baseline.deviceFingerprintHash = incomingHash;
        baseline.lastSeenAt = now;
        baseline.idleExpiresAt = Math.min(now + IDLE_TIMEOUT_MS, absDeadline);

        await redis.set(
            key,
            JSON.stringify(baseline),
            'EX',
            computeRemainingBaselineTtlSeconds(baseline, now)
        );
        return { bound: true };
    } catch (error) {
        securityLogger.warn(
            'Failed to bind device fingerprint to session baseline',
            error instanceof Error ? error : new Error(String(error)),
            { sessionId }
        );
        return { bound: false };
    }
}

/**
 * Updates lastRotatedAt and slides idleExpiresAt (never exceeding absoluteExpiresAt).
 */
export async function markSessionBaselineRotated(
    sessionId: string,
    rotatedAt: number,
    absoluteExpiresAt?: number
): Promise<void> {
    if (!sessionId) return;
    const key = `${BASELINE_KEY_PREFIX}${sessionId}`;
    try {
        const raw = await redis.get(key);
        if (!raw) return;

        const baseline = JSON.parse(raw) as SessionBaseline;
        const absDeadline =
            typeof absoluteExpiresAt === 'number' && absoluteExpiresAt > rotatedAt
                ? Math.min(
                      absoluteExpiresAt,
                      baseline.absoluteExpiresAt ?? baseline.createdAt + ABSOLUTE_MAX_AGE_MS
                  )
                : (baseline.absoluteExpiresAt ?? baseline.createdAt + ABSOLUTE_MAX_AGE_MS);

        baseline.absoluteExpiresAt = absDeadline;
        baseline.lastRotatedAt = rotatedAt;
        baseline.lastSeenAt = rotatedAt;
        baseline.idleExpiresAt = Math.min(rotatedAt + IDLE_TIMEOUT_MS, absDeadline);

        await redis.set(
            key,
            JSON.stringify(baseline),
            'EX',
            computeRemainingBaselineTtlSeconds(baseline, rotatedAt)
        );
    } catch (error) {
        securityLogger.warn(
            'Failed to update rotated timestamp on session baseline',
            error instanceof Error ? error : new Error(String(error)),
            { sessionId }
        );
    }
}

/**
 * Terminates session immediately across Redis and DB, records audit event,
 * and purges active session references.
 */
export async function killSessionAndAudit(
    sessionId: string,
    userId: string,
    nik: string,
    reason: string,
    metadata: Record<string, unknown>,
    net: NetworkContext,
    token?: string
): Promise<void> {
    try {
        // 1. Purge Redis session tokens and active session list
        if (token) {
            await redis.del(token);
        }
        await redis.del(`${BASELINE_KEY_PREFIX}${sessionId}`);
        await redis.del(`active-sessions-${userId}`);

        // 2. Delete session row in PostgreSQL using named prepared statement
        await pool.query({
            name: 'auth-delete-session-by-id',
            text: 'DELETE FROM auth.session WHERE id = $1',
            values: [sessionId],
        });

        // 3. Record audit log
        await logAuthEvent({
            userId,
            nik,
            eventType: resolveAuditEventType(metadata.anomalyType),
            status: 'BLOCKED',
            ipAddress: net.ipAddress,
            userAgent: net.userAgent,
            reason,
            metadata,
        });

        securityLogger.warn(
            'Session terminated due to critical anomaly (hijack guard)',
            undefined,
            {
                sessionId,
                userId,
                nik,
                reason,
            }
        );
    } catch (err) {
        securityLogger.error(
            'Error during session termination on anomaly',
            err instanceof Error ? err : new Error(String(err)),
            { sessionId, userId }
        );
    }
}

/**
 * Evaluates session integrity against baseline.
 * If critical anomaly is detected (OS jump, Browser Engine jump, or Impossible Travel),
 * it executes Instant Kill and throws AuthenticationError.
 */
export async function validateSessionIntegrity(
    session: {
        id: string;
        userId: string;
        token?: string;
        createdAt?: Date | string;
        expiresAt?: Date | string;
        user?: { nik?: string };
    },
    headers: Headers,
    options?: {
        deviceFingerprint?: string;
        forceSlide?: boolean;
    }
): Promise<{ allowed: boolean; reason?: string }> {
    const net = extractNetworkContext(headers);
    const { osFamily: incomingOs, browserFamily: incomingBrowser } = parseUserAgentFamilies(
        net.userAgent
    );

    const key = `${BASELINE_KEY_PREFIX}${session.id}`;
    let baselineRaw: string | null = null;

    try {
        baselineRaw = await redis.get(key);
    } catch (error) {
        // Fail-open for Redis connection errors so warehouse operations don't freeze
        securityLogger.warn(
            'Redis unavailable for session baseline check; failing open gracefully',
            error instanceof Error ? error : new Error(String(error)),
            { sessionId: session.id }
        );
        return { allowed: true };
    }

    const nik = session.user?.nik || '';
    const sessionCreatedMs = session.createdAt ? new Date(session.createdAt).getTime() : undefined;
    const sessionAbsExpiryMs = session.expiresAt
        ? new Date(session.expiresAt).getTime()
        : undefined;
    const derivedMaxExpiryMs = [
        typeof sessionAbsExpiryMs === 'number' && Number.isFinite(sessionAbsExpiryMs)
            ? sessionAbsExpiryMs
            : undefined,
        typeof sessionCreatedMs === 'number' && Number.isFinite(sessionCreatedMs)
            ? sessionCreatedMs + ABSOLUTE_MAX_AGE_MS
            : undefined,
    ]
        .filter((v): v is number => v !== undefined)
        .reduce<number | undefined>(
            (min, cur) => (min === undefined ? cur : Math.min(min, cur)),
            undefined
        );

    // If no baseline found (e.g. baseline expired or created before this feature was deployed),
    // verify session has not already exceeded 10h max before lazily anchoring a baseline
    if (!baselineRaw) {
        if (derivedMaxExpiryMs !== undefined && Date.now() >= derivedMaxExpiryMs) {
            const reason =
                'Sesi telah mencapai batas waktu maksimum 10 jam. Silakan login kembali.';
            await killSessionAndAudit(
                session.id,
                session.userId,
                nik,
                reason,
                {
                    anomalyType: 'SESSION_ABSOLUTE_EXPIRED',
                    absoluteExpiresAt: derivedMaxExpiryMs,
                },
                net,
                session.token
            );
            throw errors.auth(reason);
        }
        await recordSessionBaseline(session.id, {
            userId: session.userId,
            nik,
            headers,
            deviceFingerprint: options?.deviceFingerprint,
            absoluteExpiresAtMs: derivedMaxExpiryMs,
        });
        return { allowed: true };
    }

    let baseline: SessionBaseline;
    try {
        baseline = JSON.parse(baselineRaw);
    } catch {
        return { allowed: true };
    }

    const now = Date.now();
    const absDeadline =
        typeof baseline.absoluteExpiresAt === 'number'
            ? baseline.absoluteExpiresAt
            : baseline.createdAt + ABSOLUTE_MAX_AGE_MS;

    // ─── LIFETIME GUARD 0A: Absolute 10-Hour Hard Cap ───────────────
    if (now >= absDeadline) {
        const reason = 'Sesi telah mencapai batas waktu maksimum 10 jam. Silakan login kembali.';
        await killSessionAndAudit(
            session.id,
            session.userId,
            nik,
            reason,
            {
                anomalyType: 'SESSION_ABSOLUTE_EXPIRED',
                createdAt: baseline.createdAt,
                absoluteExpiresAt: absDeadline,
            },
            net,
            session.token
        );
        throw errors.auth(reason);
    }

    // ─── LIFETIME GUARD 0B: 30-Minute Sliding Idle Timeout ──────────
    const idleDeadline =
        typeof baseline.idleExpiresAt === 'number'
            ? baseline.idleExpiresAt
            : (baseline.lastSeenAt || baseline.createdAt) + IDLE_TIMEOUT_MS;

    if (now >= idleDeadline) {
        const reason =
            'Sesi berakhir karena tidak ada aktivitas selama 30 menit. Silakan login kembali.';
        await killSessionAndAudit(
            session.id,
            session.userId,
            nik,
            reason,
            {
                anomalyType: 'SESSION_IDLE_EXPIRED',
                lastSeenAt: baseline.lastSeenAt,
                idleExpiresAt: idleDeadline,
            },
            net,
            session.token
        );
        throw errors.auth(reason);
    }

    // ─── ANOMALY RULE 1: Automated Script / Tool Impersonation ────────
    if (incomingBrowser === 'Automated' && baseline.browserFamily !== 'Automated') {
        const reason = `Pembajakan sesi dicegah: Token sesi browser digunakan oleh skrip otomatis (${net.userAgent}).`;
        await killSessionAndAudit(
            session.id,
            session.userId,
            nik,
            reason,
            {
                anomalyType: 'AUTOMATED_TOOL',
                baseline: { os: baseline.osFamily, browser: baseline.browserFamily },
                incoming: { os: incomingOs, browser: incomingBrowser, userAgent: net.userAgent },
            },
            net,
            session.token
        );
        throw errors.auth('Sesi dihentikan demi keamanan karena terdeteksi anomali perangkat.');
    }

    // ─── ANOMALY RULE 2: Cross-OS Token Jump ─────────────────────────
    if (
        baseline.osFamily !== 'Unknown' &&
        incomingOs !== 'Unknown' &&
        baseline.osFamily !== incomingOs
    ) {
        const reason = `Pembajakan sesi dicegah: Token sesi berpindah sistem operasi dari ${baseline.osFamily} ke ${incomingOs}.`;
        await killSessionAndAudit(
            session.id,
            session.userId,
            nik,
            reason,
            {
                anomalyType: 'OS_MISMATCH',
                baseline: { os: baseline.osFamily, browser: baseline.browserFamily },
                incoming: { os: incomingOs, browser: incomingBrowser },
            },
            net,
            session.token
        );
        throw errors.auth('Sesi dihentikan demi keamanan karena terdeteksi anomali perangkat.');
    }

    // ─── ANOMALY RULE 3: Cross-Browser Engine Jump ───────────────────
    if (
        baseline.browserFamily !== 'Unknown' &&
        incomingBrowser !== 'Unknown' &&
        baseline.browserFamily !== incomingBrowser
    ) {
        const reason = `Pembajakan sesi dicegah: Token sesi berpindah peramban dari ${baseline.browserFamily} ke ${incomingBrowser}.`;
        await killSessionAndAudit(
            session.id,
            session.userId,
            nik,
            reason,
            {
                anomalyType: 'BROWSER_MISMATCH',
                baseline: { os: baseline.osFamily, browser: baseline.browserFamily },
                incoming: { os: incomingOs, browser: incomingBrowser },
            },
            net,
            session.token
        );
        throw errors.auth('Sesi dihentikan demi keamanan karena terdeteksi anomali perangkat.');
    }

    // ─── ANOMALY RULE 4: Impossible Geolocation Travel ───────────────
    if (
        baseline.country !== 'UNKNOWN' &&
        net.country !== 'UNKNOWN' &&
        baseline.country !== net.country
    ) {
        const timeDelta = now - (baseline.lastSeenAt || baseline.createdAt);
        if (timeDelta < IMPOSSIBLE_TRAVEL_MAX_DELTA_MS) {
            const reason = `Perjalanan mustahil dicegah: Akses berpindah dari negara ${baseline.country} ke ${net.country} dalam waktu ${Math.round(timeDelta / 60000)} menit.`;
            await killSessionAndAudit(
                session.id,
                session.userId,
                nik,
                reason,
                {
                    anomalyType: 'IMPOSSIBLE_TRAVEL',
                    baseline: { country: baseline.country, ip: baseline.currentIp },
                    incoming: { country: net.country, ip: net.ipAddress },
                    timeDeltaMinutes: Math.round(timeDelta / 60000),
                },
                net,
                session.token
            );
            throw errors.auth(
                'Sesi dihentikan demi keamanan karena terdeteksi perpindahan lokasi geografis yang mencurigakan.'
            );
        }
    }

    // ─── ANOMALY RULE 5: Cryptographic Device Fingerprint Binding ───
    if (baseline.deviceFingerprintHash && options?.deviceFingerprint?.trim()) {
        const incomingHash = hashDeviceFingerprint(options.deviceFingerprint);
        if (!isTimingSafeEqualHex(baseline.deviceFingerprintHash, incomingHash)) {
            const reason =
                'Pembajakan sesi dicegah: Sidik jari perangkat tidak cocok dengan sesi login awal.';
            await killSessionAndAudit(
                session.id,
                session.userId,
                nik,
                reason,
                {
                    anomalyType: 'DEVICE_FINGERPRINT_MISMATCH',
                },
                net,
                session.token
            );
            throw errors.auth(
                'Sesi dihentikan demi keamanan karena terdeteksi perbedaan perangkat.'
            );
        }
    }

    // ─── NORMAL: Mobile IP Hopping or Regular Request ─────────────────
    // If IP changed or >= 60s elapsed, slide idle deadline (clamped to 10h absolute cap)
    if (
        options?.forceSlide ||
        baseline.currentIp !== net.ipAddress ||
        now - baseline.lastSeenAt > BASELINE_SLIDE_WRITE_INTERVAL_MS
    ) {
        baseline.currentIp = net.ipAddress;
        baseline.lastSeenAt = now;
        baseline.absoluteExpiresAt = absDeadline;
        baseline.idleExpiresAt = Math.min(now + IDLE_TIMEOUT_MS, absDeadline);
        if (!baseline.deviceFingerprintHash && options?.deviceFingerprint?.trim()) {
            baseline.deviceFingerprint = '[BOUND]';
            baseline.deviceFingerprintHash = hashDeviceFingerprint(options.deviceFingerprint);
        }
        try {
            await redis.set(
                key,
                JSON.stringify(baseline),
                'EX',
                computeRemainingBaselineTtlSeconds(baseline, now)
            );
        } catch {
            // Non-blocking
        }
    }

    return { allowed: true };
}
