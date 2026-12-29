import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface RedisEntry {
    value: string;
    expiresAt: number | null;
}

const redisStore = new Map<string, RedisEntry>();
let nowOffsetMs = 0;

function fakeNow(): number {
    return Date.now() + nowOffsetMs;
}

function getFromStore(key: string): string | null {
    const entry = redisStore.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && fakeNow() >= entry.expiresAt) {
        redisStore.delete(key);
        return null;
    }
    return entry.value;
}

function setInStore(
    key: string,
    value: string,
    mode?: string,
    ttlSec?: number,
    flag?: string
): 'OK' | null {
    if (flag === 'NX' && getFromStore(key) !== null) {
        return null;
    }
    const expiresAt =
        mode === 'EX' && typeof ttlSec === 'number' ? fakeNow() + ttlSec * 1000 : null;
    redisStore.set(key, { value, expiresAt });
    return 'OK';
}

const { TEST_SECRET, mockPoolQuery, mockLogAuthEvent, mockRateLimit } = vi.hoisted(() => ({
    TEST_SECRET: 'test-better-auth-secret-32-bytes-minimum!',
    mockPoolQuery: vi.fn().mockResolvedValue({ rows: [] }),
    mockLogAuthEvent: vi.fn().mockResolvedValue(undefined),
    mockRateLimit: vi.fn().mockResolvedValue({
        success: true,
        remaining: 29,
        limit: 30,
    }),
}));

vi.mock('@/lib/redis', () => {
    const redisMock = {
        get: vi.fn(async (key: string) => getFromStore(key)),
        set: vi.fn(async (key: string, value: string, mode?: string, ttl?: number, flag?: string) =>
            setInStore(key, value, mode, ttl, flag)
        ),
        del: vi.fn(async (key: string) => {
            const existed = redisStore.delete(key);
            return existed ? 1 : 0;
        }),
        pipeline: vi.fn(() => {
            const ops: Array<() => unknown> = [];
            const pipe = {
                set(key: string, value: string, mode?: string, ttl?: number, flag?: string) {
                    ops.push(() => setInStore(key, value, mode, ttl, flag));
                    return pipe;
                },
                del(key: string) {
                    ops.push(() => (redisStore.delete(key) ? 1 : 0));
                    return pipe;
                },
                exec: vi.fn(async () => ops.map((fn) => [null, fn()])),
            };
            return pipe;
        }),
    };
    return { redis: redisMock };
});

vi.mock('@/lib/db/db', () => ({
    pool: { query: mockPoolQuery },
}));

vi.mock('@/lib/security/auth-audit.service', () => ({
    logAuthEvent: mockLogAuthEvent,
}));

vi.mock('@/lib/security/rate-limit', () => ({
    rateLimit: mockRateLimit,
}));

vi.mock('@/lib/logger', () => ({
    securityLogger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
    },
    actionLogger: {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
    },
}));

vi.mock('@/lib/auth', () => ({
    auth: {
        $context: Promise.resolve({
            secret: TEST_SECRET,
            authCookies: {
                sessionToken: {
                    name: 'better-auth.session_token',
                    attributes: {
                        httpOnly: true,
                        sameSite: 'lax',
                        path: '/',
                        secure: false,
                    },
                },
                dontRememberToken: {
                    name: 'better-auth.dont_remember',
                },
            },
        }),
    },
}));

import { POST as rotateRoutePost } from '@/app/api/auth/session/rotate/route';
import {
    bindDeviceFingerprintToSessionBaseline,
    hashDeviceFingerprint,
    recordSessionBaseline,
    validateSessionIntegrity,
} from '@/lib/security/session-anomaly.service';
import {
    generateOpaqueSessionToken,
    hashSessionToken,
    isSessionTokenStorageKey,
    parseSignedCookieToken,
    readSecondaryStorageWithRotation,
    rotateSessionToken,
    signBetterAuthCookieValue,
} from '@/lib/security/session-rotation.service';
import {
    SESSION_ABSOLUTE_MAX_AGE_SECONDS,
    SESSION_IDLE_TIMEOUT_SECONDS,
    SESSION_ROTATION_GRACE_SECONDS,
} from '@/lib/session-lifetime';

function makeHeaders(overrides: Record<string, string> = {}): Headers {
    return new Headers({
        'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
        'cf-connecting-ip': '103.10.20.30',
        'cf-ipcountry': 'ID',
        ...overrides,
    });
}

async function seedSessionInRedis(params: {
    sessionId?: string;
    userId?: string;
    nik?: string;
    token?: string;
    createdAtMs?: number;
    deviceFingerprint?: string;
}) {
    const createdAtMs = params.createdAtMs ?? Date.now();
    const absExpiryMs = createdAtMs + SESSION_ABSOLUTE_MAX_AGE_SECONDS * 1000;
    const sessionId = params.sessionId ?? 'sess-rotate-1';
    const userId = params.userId ?? 'user-1';
    const nik = params.nik ?? '16005224';
    const token = params.token ?? generateOpaqueSessionToken();
    const headers = makeHeaders();

    const sessionPayload = {
        session: {
            id: sessionId,
            userId,
            token,
            createdAt: new Date(createdAtMs).toISOString(),
            updatedAt: new Date(createdAtMs).toISOString(),
            expiresAt: new Date(absExpiryMs).toISOString(),
        },
        user: {
            id: userId,
            nik,
            email: 'tech@telkomakses.co.id',
            name: 'Test Technician',
        },
    };

    redisStore.set(token, {
        value: JSON.stringify(sessionPayload),
        expiresAt: absExpiryMs,
    });
    redisStore.set(`active-sessions-${userId}`, {
        value: JSON.stringify([{ token, expiresAt: absExpiryMs }]),
        expiresAt: absExpiryMs,
    });

    await recordSessionBaseline(sessionId, {
        userId,
        nik,
        headers,
        deviceFingerprint: params.deviceFingerprint,
        absoluteExpiresAtMs: absExpiryMs,
    });

    return { token, sessionId, userId, nik, absExpiryMs, headers };
}

describe('Rotating Sliding Session & Reuse Detection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        redisStore.clear();
        nowOffsetMs = 0;
        mockRateLimit.mockResolvedValue({ success: true, remaining: 29, limit: 30 });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('identifies opaque session token keys vs Better Auth internal Redis keys', () => {
        const opaque = generateOpaqueSessionToken();
        expect(isSessionTokenStorageKey(opaque)).toBe(true);
        expect(isSessionTokenStorageKey('active-sessions-user-1')).toBe(false);
        expect(isSessionTokenStorageKey('revoked-sessions-before-user-1')).toBe(false);
        expect(isSessionTokenStorageKey('verification:reset-token-1234567890')).toBe(false);
        expect(isSessionTokenStorageKey('auth:session-baseline:sess-1234567890')).toBe(false);
        expect(isSessionTokenStorageKey('short-key')).toBe(false);
    });

    it('signs and verifies Better Auth compatible HMAC-SHA256 cookies', () => {
        const rawToken = generateOpaqueSessionToken();
        const signed = signBetterAuthCookieValue(rawToken, TEST_SECRET);
        const encodedCookie = encodeURIComponent(signed);

        expect(parseSignedCookieToken(encodedCookie)).toBe(rawToken);
        const [tokenPart, sigPart] = signed.split('.');
        const expectedSig = crypto
            .createHmac('sha256', TEST_SECRET)
            .update(tokenPart)
            .digest('base64');
        expect(sigPart).toBe(expectedSig);
    });

    it('enforces 30-minute idle timeout even before 10-hour absolute cap', async () => {
        vi.useFakeTimers();
        const baseTime = new Date('2026-12-29T10:00:00.000Z');
        vi.setSystemTime(baseTime);

        const seeded = await seedSessionInRedis({ createdAtMs: baseTime.getTime() });

        // Advance 31 minutes without activity -> idle timeout triggers
        vi.setSystemTime(new Date(baseTime.getTime() + (SESSION_IDLE_TIMEOUT_SECONDS + 60) * 1000));

        await expect(
            validateSessionIntegrity(
                {
                    id: seeded.sessionId,
                    userId: seeded.userId,
                    token: seeded.token,
                    user: { nik: seeded.nik },
                },
                seeded.headers
            )
        ).rejects.toThrow('30 menit');

        expect(mockLogAuthEvent).toHaveBeenCalledWith(
            expect.objectContaining({
                eventType: 'SESSION_IDLE_EXPIRED',
                status: 'BLOCKED',
                nik: seeded.nik,
            })
        );
    });

    it('enforces 10-hour absolute cap even when session stays continuously active', async () => {
        vi.useFakeTimers();
        const baseTime = new Date('2026-12-29T00:00:00.000Z');
        vi.setSystemTime(baseTime);

        const seeded = await seedSessionInRedis({ createdAtMs: baseTime.getTime() });

        // Simulate continuous activity every 20 minutes up to 9h 45m (idle deadline clamped at 10h)
        for (let elapsedMin = 20; elapsedMin <= 9 * 60 + 40; elapsedMin += 20) {
            vi.setSystemTime(new Date(baseTime.getTime() + elapsedMin * 60 * 1000));
            await validateSessionIntegrity(
                {
                    id: seeded.sessionId,
                    userId: seeded.userId,
                    token: seeded.token,
                    user: { nik: seeded.nik },
                },
                seeded.headers,
                { forceSlide: true }
            );
        }

        vi.setSystemTime(new Date(baseTime.getTime() + (9 * 60 + 45) * 60 * 1000));
        await validateSessionIntegrity(
            {
                id: seeded.sessionId,
                userId: seeded.userId,
                token: seeded.token,
                user: { nik: seeded.nik },
            },
            seeded.headers,
            { forceSlide: true }
        );

        const baselineValue =
            redisStore.get(`auth:session-baseline:${seeded.sessionId}`)?.value ?? '{}';
        const baselineAfterSlide = JSON.parse(baselineValue);
        expect(baselineAfterSlide.idleExpiresAt).toBe(seeded.absExpiryMs);

        // Advance past 10h -> rejected by hard cap even though only 16m passed since last activity
        vi.setSystemTime(
            new Date(baseTime.getTime() + SESSION_ABSOLUTE_MAX_AGE_SECONDS * 1000 + 60_000)
        );

        await expect(
            validateSessionIntegrity(
                {
                    id: seeded.sessionId,
                    userId: seeded.userId,
                    token: seeded.token,
                    user: { nik: seeded.nik },
                },
                seeded.headers
            )
        ).rejects.toThrow('10 jam');

        expect(mockLogAuthEvent).toHaveBeenCalledWith(
            expect.objectContaining({
                eventType: 'LOGOUT_TIMEOUT',
                status: 'BLOCKED',
            })
        );
    });

    it('binds device fingerprint hash and rejects spoofed devices on validation/rotation', async () => {
        const seeded = await seedSessionInRedis({});
        const bindRes = await bindDeviceFingerprintToSessionBaseline(
            seeded.sessionId,
            'trusted-browser-fingerprint-abcdef12'
        );
        expect(bindRes.bound).toBe(true);

        const rawBaseline =
            redisStore.get(`auth:session-baseline:${seeded.sessionId}`)?.value ?? '';
        expect(rawBaseline).not.toContain('trusted-browser-fingerprint-abcdef12');
        expect(rawBaseline).toContain(
            hashDeviceFingerprint('trusted-browser-fingerprint-abcdef12')
        );

        // Attempt to overwrite binding with a different fingerprint is refused
        const hijackBind = await bindDeviceFingerprintToSessionBaseline(
            seeded.sessionId,
            'attacker-fingerprint-99999999'
        );
        expect(hijackBind.mismatch).toBe(true);

        // Rotation with mismatched fingerprint kills session immediately
        const rotateRes = await rotateSessionToken({
            presentedToken: seeded.token,
            headers: seeded.headers,
            deviceFingerprint: 'attacker-fingerprint-99999999',
            force: true,
        });
        expect(rotateRes.status).toBe('hijack_detected');
        expect(redisStore.has(seeded.token)).toBe(false);
    });

    it('rotates token after 5m, allows 20s grace forwarding, and kills session on post-grace token reuse', async () => {
        vi.useFakeTimers();
        const baseTime = new Date('2026-12-29T08:00:00.000Z');
        vi.setSystemTime(baseTime);

        const seeded = await seedSessionInRedis({
            createdAtMs: baseTime.getTime(),
            deviceFingerprint: 'device-fp-valid-123456',
        });
        const oldToken = seeded.token;

        // Before 5 minutes (at 2m): skipped_recent, no rotation
        vi.setSystemTime(new Date(baseTime.getTime() + 2 * 60 * 1000));
        const earlyRes = await rotateSessionToken({
            presentedToken: oldToken,
            headers: seeded.headers,
            deviceFingerprint: 'device-fp-valid-123456',
        });
        expect(earlyRes.status).toBe('skipped_recent');
        expect(redisStore.has(oldToken)).toBe(true);

        // After 5m 5s: rotates to new token
        const rotateAt = new Date(baseTime.getTime() + 5 * 60 * 1000 + 5_000);
        vi.setSystemTime(rotateAt);
        const rotated = await rotateSessionToken({
            presentedToken: oldToken,
            headers: seeded.headers,
            deviceFingerprint: 'device-fp-valid-123456',
        });
        expect(rotated.status).toBe('rotated');
        expect(rotated.newToken).toBeTruthy();
        expect(rotated.newToken).not.toBe(oldToken);
        const newToken = rotated.newToken ?? '';
        expect(newToken.length).toBeGreaterThanOrEqual(24);

        expect(redisStore.has(oldToken)).toBe(false);
        expect(redisStore.has(newToken)).toBe(true);

        // Within 20s grace window (at +5s): concurrent tab using oldToken gets grace forwarding
        vi.setSystemTime(new Date(rotateAt.getTime() + 5_000));
        const graceRead = await readSecondaryStorageWithRotation(oldToken);
        expect(graceRead).not.toBeNull();
        expect(JSON.parse(graceRead ?? '{}').session.token).toBe(newToken);

        const graceRotate = await rotateSessionToken({
            presentedToken: oldToken,
            headers: seeded.headers,
            deviceFingerprint: 'device-fp-valid-123456',
        });
        expect(graceRotate.status).toBe('grace_forwarded');
        expect(graceRotate.newToken).toBe(newToken);

        // After 20s grace window (+25s): replaying oldToken is flagged as TOKEN REUSE ATTACK!
        vi.setSystemTime(
            new Date(rotateAt.getTime() + (SESSION_ROTATION_GRACE_SECONDS + 5) * 1000)
        );
        const replayRead = await readSecondaryStorageWithRotation(oldToken);
        expect(replayRead).toBeNull();

        // Active replacement token & session list MUST be completely purged!
        expect(redisStore.has(newToken)).toBe(false);
        expect(redisStore.has(`active-sessions-${seeded.userId}`)).toBe(false);
        expect(redisStore.has(`auth:session-baseline:${seeded.sessionId}`)).toBe(false);
        expect(redisStore.get(`revoked-sessions-before-${seeded.userId}`)).toBeDefined();
        expect(mockPoolQuery).toHaveBeenCalledWith(
            expect.objectContaining({
                text: 'DELETE FROM auth.session WHERE "userId" = $1',
                values: [seeded.userId],
            })
        );
        expect(mockLogAuthEvent).toHaveBeenCalledWith(
            expect.objectContaining({
                eventType: 'SESSION_TOKEN_REUSE_DETECTED',
                status: 'BLOCKED',
                nik: seeded.nik,
                metadata: expect.objectContaining({
                    sessionId: seeded.sessionId,
                    tokenHashPrefix: hashSessionToken(oldToken).slice(0, 12),
                }),
            })
        );
    });

    it('POST /api/auth/session/rotate sets signed HttpOnly cookie, handles dont_remember, and blocks tampered cookies', async () => {
        vi.useFakeTimers();
        const baseTime = new Date('2026-12-29T08:00:00.000Z');
        vi.setSystemTime(baseTime);

        const seeded = await seedSessionInRedis({
            createdAtMs: baseTime.getTime(),
            deviceFingerprint: 'device-fp-route-123456',
        });

        // Tampered HMAC signature -> 401
        const tamperedReq = new NextRequest(
            'https://mtms-app.credea.biz.id/api/auth/session/rotate',
            {
                method: 'POST',
                headers: {
                    cookie: `better-auth.session_token=${seeded.token}.tamperedSig`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify({ deviceFingerprint: 'device-fp-route-123456' }),
            }
        );
        const tamperedRes = await rotateRoutePost(tamperedReq);
        expect(tamperedRes.status).toBe(401);

        // Advance 6 minutes, valid signed cookie + dont_remember -> rotates without Max-Age
        vi.setSystemTime(new Date(baseTime.getTime() + 6 * 60 * 1000));
        const signedCookie = encodeURIComponent(
            signBetterAuthCookieValue(seeded.token, TEST_SECRET)
        );
        const validReq = new NextRequest('https://mtms-app.credea.biz.id/api/auth/session/rotate', {
            method: 'POST',
            headers: {
                cookie: `better-auth.session_token=${signedCookie}; better-auth.dont_remember=1`,
                'user-agent': seeded.headers.get('user-agent') ?? '',
                'cf-connecting-ip': '103.10.20.30',
                'cf-ipcountry': 'ID',
                'content-type': 'application/json',
            },
            body: JSON.stringify({ deviceFingerprint: 'device-fp-route-123456' }),
        });

        const validRes = await rotateRoutePost(validReq);
        expect(validRes.status).toBe(200);
        const payload = await validRes.json();
        expect(payload.rotated).toBe(true);

        const setCookieHeader = validRes.headers.get('set-cookie') ?? '';
        expect(setCookieHeader).toContain('better-auth.session_token=');
        expect(setCookieHeader).toContain('HttpOnly');
        expect(setCookieHeader).not.toContain('Max-Age=');

        // Extract rotated Set-Cookie token value and verify route works when rate-limited -> 429
        mockRateLimit.mockResolvedValueOnce({
            success: false,
            remaining: 0,
            limit: 30,
            resetTime: new Date(Date.now() + 45_000),
        });
        const limitedRes = await rotateRoutePost(validReq);
        expect(limitedRes.status).toBe(429);
        expect(limitedRes.headers.get('retry-after')).toBe('45');
    });
});
