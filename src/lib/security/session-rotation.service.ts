import crypto from 'node:crypto';
import { pool } from '@/lib/db/db';
import { AppError } from '@/lib/errors';
import { securityLogger } from '@/lib/logger';
import { redis } from '@/lib/redis';
import {
    SESSION_ABSOLUTE_MAX_AGE_SECONDS,
    SESSION_IDLE_TIMEOUT_SECONDS,
    SESSION_ROTATION_GRACE_SECONDS,
    SESSION_ROTATION_INTERVAL_SECONDS,
} from '@/lib/session-lifetime';
import { logAuthEvent } from './auth-audit.service';
import {
    extractNetworkContext,
    getSessionBaseline,
    killSessionAndAudit,
    markSessionBaselineRotated,
    validateSessionIntegrity,
} from './session-anomaly.service';

const GRACE_KEY_PREFIX = 'auth:session-grace:';
const REVOKED_KEY_PREFIX = 'auth:session-revoked:';
const ROTATE_LOCK_PREFIX = 'auth:session-rotate-lock:';
const REUSE_HANDLED_PREFIX = 'auth:session-reuse-handled:';

const ABSOLUTE_MAX_AGE_MS = SESSION_ABSOLUTE_MAX_AGE_SECONDS * 1000;
const IDLE_TIMEOUT_MS = SESSION_IDLE_TIMEOUT_SECONDS * 1000;
const ROTATION_INTERVAL_MS = SESSION_ROTATION_INTERVAL_SECONDS * 1000;
const ROTATION_GRACE_MS = SESSION_ROTATION_GRACE_SECONDS * 1000;
const SESSION_TOKEN_KEY_PATTERN = /^[A-Za-z0-9_-]{24,128}$/;

interface GraceRecord {
    replacementToken: string;
    sessionId: string;
    userId: string;
    nik: string;
    graceUntilMs: number;
}

interface RevokedRecord {
    sessionId: string;
    userId: string;
    nik: string;
    rotatedAt: number;
}

interface ActiveSessionEntry {
    token: string;
    expiresAt: number | string;
}

interface StoredBetterAuthSession {
    session: {
        id: string;
        userId: string;
        token: string;
        createdAt: Date | string;
        expiresAt: Date | string;
        updatedAt?: Date | string;
        ipAddress?: string | null;
        userAgent?: string | null;
    };
    user: {
        id: string;
        nik?: string;
        email?: string;
        name?: string;
        [key: string]: unknown;
    };
}

export interface RotateSessionResult {
    status:
        | 'rotated'
        | 'skipped_recent'
        | 'grace_forwarded'
        | 'reuse_detected'
        | 'expired_idle'
        | 'expired_absolute'
        | 'hijack_detected'
        | 'invalid';
    sessionId?: string;
    userId?: string;
    nik?: string;
    newToken?: string;
    idleExpiresAt?: number;
    absoluteExpiresAt?: number;
    reason?: string;
}

/**
 * Distinguishes Better Auth opaque session tokens stored in Redis from internal index keys
 * (`active-sessions-*`, `revoked-sessions-before-*`, `verification:*`, `auth:*`).
 */
export function isSessionTokenStorageKey(key: string): boolean {
    if (!key || !SESSION_TOKEN_KEY_PATTERN.test(key)) {
        return false;
    }
    return (
        !key.startsWith('active-sessions-') &&
        !key.startsWith('revoked-sessions-before-') &&
        !key.startsWith('verification:') &&
        !key.startsWith('auth:') &&
        !key.startsWith('two-factor-') &&
        !key.startsWith('rate-limit')
    );
}

/**
 * Computes a one-way SHA-256 hex digest of an opaque session token so plaintext tokens
 * are never placed in auxiliary Redis keys or security audit logs.
 */
export function hashSessionToken(rawToken: string): string {
    return crypto.createHash('sha256').update(rawToken).digest('hex');
}

/**
 * Generates a 256-bit URL-safe opaque session token suitable for Better Auth cookie/Redis keys.
 */
export function generateOpaqueSessionToken(): string {
    return crypto.randomBytes(32).toString('base64url');
}

/**
 * Produces the raw `${token}.${hmacBase64}` payload matching `better-call` cookie signing.
 * NextResponse/cookie serializers handle URL encoding once.
 */
export function signBetterAuthCookieValue(rawToken: string, secret: string): string {
    const signature = crypto.createHmac('sha256', secret).update(rawToken).digest('base64');
    return `${rawToken}.${signature}`;
}

/**
 * Extracts the raw token from a Better Auth signed cookie value (`token.signature` or URL-encoded).
 */
export function parseSignedCookieToken(rawCookieValue: string | undefined | null): string | null {
    if (!rawCookieValue) return null;
    let decoded = rawCookieValue.trim();
    try {
        decoded = decodeURIComponent(decoded);
    } catch {
        // Keep raw value if malformed encoding; token regex check below rejects invalid tokens
    }
    const dotIdx = decoded.lastIndexOf('.');
    const tokenPart = dotIdx > 0 ? decoded.slice(0, dotIdx) : decoded;
    return isSessionTokenStorageKey(tokenPart) ? tokenPart : null;
}

async function resolveOptionalRequestHeaders(provided?: Headers): Promise<Headers | undefined> {
    if (provided) return provided;
    try {
        const { headers } = await import('next/headers');
        return await headers();
    } catch {
        return undefined;
    }
}

async function deleteKeysBestEffort(keys: string[]): Promise<void> {
    const uniqueKeys = [...new Set(keys.filter(Boolean))];
    if (uniqueKeys.length === 0) return;
    await Promise.allSettled(uniqueKeys.map((k) => redis.del(k)));
}

/**
 * Revokes all active sessions for a user when a previously rotated opaque token is replayed
 * outside the short in-flight grace window.
 */
export async function handleSessionTokenReuseDetected(
    replayedToken: string,
    revoked: RevokedRecord,
    providedHeaders?: Headers
): Promise<void> {
    const tokenHash = hashSessionToken(replayedToken);
    const dedupeKey = `${REUSE_HANDLED_PREFIX}${tokenHash}`;
    let shouldAuditAndKill = true;

    try {
        const acquired = await redis.set(dedupeKey, '1', 'EX', 60, 'NX');
        shouldAuditAndKill = acquired === 'OK';
    } catch {
        shouldAuditAndKill = true;
    }

    if (!shouldAuditAndKill) {
        return;
    }

    const reqHeaders = await resolveOptionalRequestHeaders(providedHeaders);
    const net = reqHeaders
        ? extractNetworkContext(reqHeaders)
        : { ipAddress: null, userAgent: null, country: 'UNKNOWN' };

    try {
        const activeListKey = `active-sessions-${revoked.userId}`;
        const activeListRaw = await redis.get(activeListKey);
        const tokensToDelete: string[] = [
            replayedToken,
            activeListKey,
            `auth:session-baseline:${revoked.sessionId}`,
            `${GRACE_KEY_PREFIX}${tokenHash}`,
        ];

        if (revoked.nik) {
            tokensToDelete.push(`presence:${revoked.nik}`);
        }

        if (activeListRaw) {
            try {
                const entries = JSON.parse(activeListRaw) as ActiveSessionEntry[];
                if (Array.isArray(entries)) {
                    for (const entry of entries) {
                        if (entry?.token) {
                            tokensToDelete.push(entry.token);
                        }
                    }
                }
            } catch {
                // Ignore malformed list
            }
        }

        await deleteKeysBestEffort(tokensToDelete);

        await redis.set(
            `revoked-sessions-before-${revoked.userId}`,
            String(Date.now()),
            'EX',
            SESSION_ABSOLUTE_MAX_AGE_SECONDS
        );

        await pool.query({
            name: 'auth-delete-sessions-on-token-reuse',
            text: 'DELETE FROM auth.session WHERE "userId" = $1',
            values: [revoked.userId],
        });

        await logAuthEvent({
            userId: revoked.userId,
            nik: revoked.nik,
            eventType: 'SESSION_TOKEN_REUSE_DETECTED',
            status: 'BLOCKED',
            ipAddress: net.ipAddress,
            userAgent: net.userAgent,
            reason: 'Deteksi penggunaan ulang token sesi yang sudah dirotasi setelah grace window berakhir.',
            metadata: {
                sessionId: revoked.sessionId,
                rotatedAt: revoked.rotatedAt,
                tokenHashPrefix: tokenHash.slice(0, 12),
            },
        });

        securityLogger.warn(
            'Rotated session token reuse detected; all user sessions killed',
            undefined,
            {
                sessionId: revoked.sessionId,
                userId: revoked.userId,
                nik: revoked.nik,
                tokenHashPrefix: tokenHash.slice(0, 12),
            }
        );
    } catch (error) {
        securityLogger.error(
            'Error killing sessions after rotated token reuse detection',
            error instanceof Error ? error : new Error(String(error)),
            { sessionId: revoked.sessionId, userId: revoked.userId }
        );
    }
}

/**
 * Secondary storage reader wired into Better Auth `secondaryStorage.get`.
 * - Live tokens return immediately in 1 Redis GET.
 * - Missing opaque token keys check the 20s in-flight grace forwarder before checking reuse.
 * - Replaying a rotated token outside the grace window kills the user session & returns `null`.
 */
export async function readSecondaryStorageWithRotation(key: string): Promise<string | null> {
    const directValue = await redis.get(key);
    if (directValue !== null) {
        return directValue;
    }

    if (!isSessionTokenStorageKey(key)) {
        return null;
    }

    const tokenHash = hashSessionToken(key);
    try {
        const graceRaw = await redis.get(`${GRACE_KEY_PREFIX}${tokenHash}`);
        if (graceRaw) {
            const grace = JSON.parse(graceRaw) as GraceRecord;
            if (grace.replacementToken && Date.now() <= grace.graceUntilMs) {
                const replacementSession = await redis.get(grace.replacementToken);
                if (replacementSession !== null) {
                    return replacementSession;
                }
            }
        }

        const revokedRaw = await redis.get(`${REVOKED_KEY_PREFIX}${tokenHash}`);
        if (revokedRaw) {
            const revoked = JSON.parse(revokedRaw) as RevokedRecord;
            await handleSessionTokenReuseDetected(key, revoked);
        }
    } catch (error) {
        securityLogger.warn(
            'Error resolving secondary storage grace/reuse state; failing closed',
            error instanceof Error ? error : new Error(String(error)),
            { tokenHashPrefix: tokenHash.slice(0, 12) }
        );
    }

    return null;
}

function classifyIntegrityFailure(
    message: string
): 'expired_idle' | 'expired_absolute' | 'hijack_detected' {
    const lower = message.toLowerCase();
    if (lower.includes('30 menit') || lower.includes('idle')) {
        return 'expired_idle';
    }
    if (lower.includes('10 jam') || lower.includes('batas waktu maksimum')) {
        return 'expired_absolute';
    }
    return 'hijack_detected';
}

/**
 * Slides the 30-minute idle timer and rotates the opaque session token (every 5 minutes)
 * while strictly capping total lifetime at 10 hours from initial login.
 */
export async function rotateSessionToken(params: {
    presentedToken: string;
    headers: Headers;
    deviceFingerprint?: string;
    force?: boolean;
    requireFingerprintIfBound?: boolean;
}): Promise<RotateSessionResult> {
    const { presentedToken, headers, deviceFingerprint, force, requireFingerprintIfBound } = params;

    if (!isSessionTokenStorageKey(presentedToken)) {
        return { status: 'invalid', reason: 'Format token sesi tidak valid.' };
    }

    const tokenHash = hashSessionToken(presentedToken);
    const directRaw = await redis.get(presentedToken);

    if (directRaw === null) {
        // Concurrent request in 20s grace window?
        const graceRaw = await redis.get(`${GRACE_KEY_PREFIX}${tokenHash}`);
        if (graceRaw) {
            const grace = JSON.parse(graceRaw) as GraceRecord;
            if (grace.replacementToken && Date.now() <= grace.graceUntilMs) {
                const replacementRaw = await redis.get(grace.replacementToken);
                if (replacementRaw) {
                    const replacementParsed = JSON.parse(replacementRaw) as StoredBetterAuthSession;
                    const baseline = await getSessionBaseline(grace.sessionId);
                    if (
                        requireFingerprintIfBound &&
                        baseline?.deviceFingerprintHash &&
                        !deviceFingerprint?.trim()
                    ) {
                        await killSessionAndAudit(
                            grace.sessionId,
                            grace.userId,
                            grace.nik,
                            'Pembajakan sesi dicegah: Permintaan rotasi tidak menyertakan sidik jari perangkat terikat.',
                            { anomalyType: 'DEVICE_FINGERPRINT_MISSING' },
                            extractNetworkContext(headers),
                            grace.replacementToken
                        );
                        return {
                            status: 'hijack_detected',
                            sessionId: grace.sessionId,
                            userId: grace.userId,
                            nik: grace.nik,
                            reason: 'Sidik jari perangkat tidak disertakan.',
                        };
                    }
                    try {
                        await validateSessionIntegrity(
                            {
                                id: replacementParsed.session.id,
                                userId: replacementParsed.session.userId,
                                token: grace.replacementToken,
                                createdAt: replacementParsed.session.createdAt,
                                expiresAt: replacementParsed.session.expiresAt,
                                user: { nik: replacementParsed.user?.nik ?? grace.nik },
                            },
                            headers,
                            { deviceFingerprint, forceSlide: true }
                        );
                    } catch (err) {
                        const msg =
                            err instanceof AppError || err instanceof Error
                                ? err.message
                                : 'Sesi tidak valid atau berakhir.';
                        return {
                            status: classifyIntegrityFailure(msg),
                            sessionId: grace.sessionId,
                            userId: grace.userId,
                            nik: grace.nik,
                            reason: msg,
                        };
                    }
                    const updatedBaseline = await getSessionBaseline(grace.sessionId);
                    const absDeadline =
                        updatedBaseline?.absoluteExpiresAt ??
                        new Date(replacementParsed.session.expiresAt).getTime();
                    return {
                        status: 'grace_forwarded',
                        sessionId: grace.sessionId,
                        userId: grace.userId,
                        nik: grace.nik,
                        newToken: grace.replacementToken,
                        idleExpiresAt:
                            updatedBaseline?.idleExpiresAt ??
                            Math.min(Date.now() + IDLE_TIMEOUT_MS, absDeadline),
                        absoluteExpiresAt: absDeadline,
                    };
                }
            }
        }

        const revokedRaw = await redis.get(`${REVOKED_KEY_PREFIX}${tokenHash}`);
        if (revokedRaw) {
            const revoked = JSON.parse(revokedRaw) as RevokedRecord;
            await handleSessionTokenReuseDetected(presentedToken, revoked, headers);
            return {
                status: 'reuse_detected',
                sessionId: revoked.sessionId,
                userId: revoked.userId,
                nik: revoked.nik,
                reason: 'Token sesi lama terdeteksi digunakan kembali. Sesi dihentikan demi keamanan.',
            };
        }

        return { status: 'invalid', reason: 'Sesi tidak ditemukan atau sudah kedaluwarsa.' };
    }

    let sessionObj: StoredBetterAuthSession;
    try {
        sessionObj = JSON.parse(directRaw) as StoredBetterAuthSession;
    } catch {
        return { status: 'invalid', reason: 'Payload sesi tidak valid.' };
    }

    const sessionId = sessionObj.session?.id;
    const userId = sessionObj.session?.userId;
    const nik = String(sessionObj.user?.nik ?? '');

    if (!sessionId || !userId) {
        return { status: 'invalid', reason: 'Metadata sesi tidak lengkap.' };
    }

    const existingBaseline = await getSessionBaseline(sessionId);
    if (
        requireFingerprintIfBound &&
        existingBaseline?.deviceFingerprintHash &&
        !deviceFingerprint?.trim()
    ) {
        await killSessionAndAudit(
            sessionId,
            userId,
            nik,
            'Pembajakan sesi dicegah: Permintaan rotasi tidak menyertakan sidik jari perangkat terikat.',
            { anomalyType: 'DEVICE_FINGERPRINT_MISSING' },
            extractNetworkContext(headers),
            presentedToken
        );
        return {
            status: 'hijack_detected',
            sessionId,
            userId,
            nik,
            reason: 'Sidik jari perangkat diperlukan untuk sesi ini.',
        };
    }

    try {
        await validateSessionIntegrity(
            {
                id: sessionId,
                userId,
                token: presentedToken,
                createdAt: sessionObj.session.createdAt,
                expiresAt: sessionObj.session.expiresAt,
                user: { nik },
            },
            headers,
            { deviceFingerprint, forceSlide: true }
        );
    } catch (err) {
        const msg =
            err instanceof AppError || err instanceof Error
                ? err.message
                : 'Sesi dihentikan karena anomali keamanan.';
        return {
            status: classifyIntegrityFailure(msg),
            sessionId,
            userId,
            nik,
            reason: msg,
        };
    }

    const now = Date.now();
    const baseline = await getSessionBaseline(sessionId);
    const sessionCreatedMs = new Date(sessionObj.session.createdAt).getTime();
    const sessionExpiresMs = new Date(sessionObj.session.expiresAt).getTime();
    const rawAbsDeadline = Math.min(
        baseline?.absoluteExpiresAt ?? sessionExpiresMs,
        Number.isFinite(sessionCreatedMs)
            ? sessionCreatedMs + ABSOLUTE_MAX_AGE_MS
            : sessionExpiresMs
    );
    const remainingAbsSeconds = Math.floor((rawAbsDeadline - now) / 1000);

    if (!Number.isFinite(remainingAbsSeconds) || remainingAbsSeconds <= 0) {
        await killSessionAndAudit(
            sessionId,
            userId,
            nik,
            'Sesi telah mencapai batas waktu maksimum 10 jam. Silakan login kembali.',
            { anomalyType: 'SESSION_ABSOLUTE_EXPIRED', absoluteExpiresAt: rawAbsDeadline },
            extractNetworkContext(headers),
            presentedToken
        );
        return {
            status: 'expired_absolute',
            sessionId,
            userId,
            nik,
            reason: 'Sesi telah mencapai batas waktu maksimum 10 jam.',
        };
    }

    const idleDeadline = Math.min(now + IDLE_TIMEOUT_MS, rawAbsDeadline);
    const lastRotatedAt = baseline?.lastRotatedAt ?? baseline?.createdAt ?? now;

    if (!force && now - lastRotatedAt < ROTATION_INTERVAL_MS) {
        return {
            status: 'skipped_recent',
            sessionId,
            userId,
            nik,
            idleExpiresAt: idleDeadline,
            absoluteExpiresAt: rawAbsDeadline,
        };
    }

    const lockKey = `${ROTATE_LOCK_PREFIX}${tokenHash}`;
    let lockAcquired = false;
    try {
        lockAcquired = (await redis.set(lockKey, '1', 'EX', 10, 'NX')) === 'OK';
    } catch {
        lockAcquired = false;
    }

    if (!lockAcquired) {
        // Another request is rotating this exact token right now; check grace once
        const graceRaw = await redis.get(`${GRACE_KEY_PREFIX}${tokenHash}`);
        if (graceRaw) {
            const grace = JSON.parse(graceRaw) as GraceRecord;
            if (grace.replacementToken) {
                return {
                    status: 'grace_forwarded',
                    sessionId,
                    userId,
                    nik,
                    newToken: grace.replacementToken,
                    idleExpiresAt: idleDeadline,
                    absoluteExpiresAt: rawAbsDeadline,
                };
            }
        }
        return {
            status: 'skipped_recent',
            sessionId,
            userId,
            nik,
            idleExpiresAt: idleDeadline,
            absoluteExpiresAt: rawAbsDeadline,
        };
    }

    try {
        // Re-check under lock in case another tab completed rotation just before lock check
        const currentDirect = await redis.get(presentedToken);
        if (!currentDirect) {
            const graceRaw = await redis.get(`${GRACE_KEY_PREFIX}${tokenHash}`);
            if (graceRaw) {
                const grace = JSON.parse(graceRaw) as GraceRecord;
                return {
                    status: 'grace_forwarded',
                    sessionId,
                    userId,
                    nik,
                    newToken: grace.replacementToken,
                    idleExpiresAt: idleDeadline,
                    absoluteExpiresAt: rawAbsDeadline,
                };
            }
            return { status: 'invalid', reason: 'Token sesi sudah tidak aktif.' };
        }

        const newToken = generateOpaqueSessionToken();
        const nextSessionObj: StoredBetterAuthSession = {
            ...sessionObj,
            session: {
                ...sessionObj.session,
                token: newToken,
                updatedAt: new Date(now).toISOString(),
                expiresAt: new Date(rawAbsDeadline).toISOString(),
            },
        };

        const activeListKey = `active-sessions-${userId}`;
        let updatedActiveList: ActiveSessionEntry[] = [
            { token: newToken, expiresAt: rawAbsDeadline },
        ];
        const activeListRaw = await redis.get(activeListKey);
        if (activeListRaw) {
            try {
                const parsedList = JSON.parse(activeListRaw) as ActiveSessionEntry[];
                if (Array.isArray(parsedList)) {
                    const filtered = parsedList.filter(
                        (entry) => entry?.token && entry.token !== presentedToken
                    );
                    filtered.push({ token: newToken, expiresAt: rawAbsDeadline });
                    updatedActiveList = filtered;
                }
            } catch {
                // Keep fresh single entry list if corrupted
            }
        }

        const graceRecord: GraceRecord = {
            replacementToken: newToken,
            sessionId,
            userId,
            nik,
            graceUntilMs: now + ROTATION_GRACE_MS,
        };
        const revokedRecord: RevokedRecord = {
            sessionId,
            userId,
            nik,
            rotatedAt: now,
        };

        const newSessionJson = JSON.stringify(nextSessionObj);
        const graceJson = JSON.stringify(graceRecord);
        const revokedJson = JSON.stringify(revokedRecord);
        const activeListJson = JSON.stringify(updatedActiveList);

        if (typeof redis.pipeline === 'function') {
            const pipe = redis.pipeline();
            pipe.set(newToken, newSessionJson, 'EX', remainingAbsSeconds);
            pipe.set(
                `${GRACE_KEY_PREFIX}${tokenHash}`,
                graceJson,
                'EX',
                SESSION_ROTATION_GRACE_SECONDS
            );
            pipe.set(`${REVOKED_KEY_PREFIX}${tokenHash}`, revokedJson, 'EX', remainingAbsSeconds);
            pipe.set(activeListKey, activeListJson, 'EX', remainingAbsSeconds);
            pipe.del(presentedToken);
            await pipe.exec();
        } else {
            await redis.set(newToken, newSessionJson, 'EX', remainingAbsSeconds);
            await redis.set(
                `${GRACE_KEY_PREFIX}${tokenHash}`,
                graceJson,
                'EX',
                SESSION_ROTATION_GRACE_SECONDS
            );
            await redis.set(
                `${REVOKED_KEY_PREFIX}${tokenHash}`,
                revokedJson,
                'EX',
                remainingAbsSeconds
            );
            await redis.set(activeListKey, activeListJson, 'EX', remainingAbsSeconds);
            await redis.del(presentedToken);
        }

        await markSessionBaselineRotated(sessionId, now, rawAbsDeadline);

        return {
            status: 'rotated',
            sessionId,
            userId,
            nik,
            newToken,
            idleExpiresAt: idleDeadline,
            absoluteExpiresAt: rawAbsDeadline,
        };
    } finally {
        await redis.del(lockKey).catch(() => {});
    }
}
