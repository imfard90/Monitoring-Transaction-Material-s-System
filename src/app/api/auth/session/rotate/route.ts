import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { auth } from '@/lib/auth';
import { securityLogger } from '@/lib/logger';
import { rateLimit } from '@/lib/security/rate-limit';
import { extractNetworkContext } from '@/lib/security/session-anomaly.service';
import {
    hashSessionToken,
    parseSignedCookieToken,
    rotateSessionToken,
    signBetterAuthCookieValue,
} from '@/lib/security/session-rotation.service';
import { SESSION_ABSOLUTE_MAX_AGE_SECONDS } from '@/lib/session-lifetime';

const rotateBodySchema = z
    .object({
        deviceFingerprint: z.string().min(8).max(128).optional(),
        force: z.boolean().optional(),
    })
    .optional();

function verifyBetterAuthSignedCookie(
    rawCookieValue: string | undefined,
    secret: string
): string | null {
    if (!rawCookieValue || !secret) return null;

    let decoded = rawCookieValue.trim();
    try {
        decoded = decodeURIComponent(decoded);
    } catch {
        return null;
    }

    const dotIdx = decoded.lastIndexOf('.');
    if (dotIdx <= 0 || dotIdx === decoded.length - 1) {
        return null;
    }

    const tokenPart = parseSignedCookieToken(decoded);
    const sigPart = decoded.slice(dotIdx + 1);
    if (!tokenPart || !sigPart) {
        return null;
    }

    const expectedSig = crypto.createHmac('sha256', secret).update(tokenPart).digest('base64');
    const actualBuf = Buffer.from(sigPart, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (actualBuf.length !== expectedBuf.length) {
        return null;
    }

    return crypto.timingSafeEqual(actualBuf, expectedBuf) ? tokenPart : null;
}

function clearSessionCookies(response: NextResponse, primaryCookieName: string): void {
    const names = new Set([
        primaryCookieName,
        'better-auth.session_token',
        '__Secure-better-auth.session_token',
    ]);
    for (const name of names) {
        response.cookies.delete(name);
    }
}

function extractRawSessionCookieFromRequest(
    request: Request,
    primaryCookieName: string
): string | undefined {
    const reqWithCookies = request as Request & {
        cookies?: { get(name: string): { value: string } | undefined };
    };
    if (reqWithCookies.cookies) {
        return (
            reqWithCookies.cookies.get(primaryCookieName)?.value ??
            reqWithCookies.cookies.get('__Secure-better-auth.session_token')?.value ??
            reqWithCookies.cookies.get('better-auth.session_token')?.value
        );
    }

    const cookieHeader = request.headers.get('cookie');
    if (!cookieHeader) return undefined;
    const candidates = [
        primaryCookieName,
        '__Secure-better-auth.session_token',
        'better-auth.session_token',
    ];
    for (const part of cookieHeader.split(';')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx <= 0) continue;
        const name = part.slice(0, eqIdx).trim();
        if (candidates.includes(name)) {
            return part.slice(eqIdx + 1).trim();
        }
    }
    return undefined;
}

function hasDontRememberCookie(request: Request, dontRememberCookieName: string): boolean {
    const reqWithCookies = request as Request & {
        cookies?: { get(name: string): { value: string } | undefined };
    };
    if (reqWithCookies.cookies) {
        return Boolean(
            reqWithCookies.cookies.get(dontRememberCookieName)?.value ??
                reqWithCookies.cookies.get('__Secure-better-auth.dont_remember')?.value ??
                reqWithCookies.cookies.get('better-auth.dont_remember')?.value
        );
    }
    const cookieHeader = request.headers.get('cookie') ?? '';
    return (
        cookieHeader.includes(`${dontRememberCookieName}=`) ||
        cookieHeader.includes('better-auth.dont_remember=')
    );
}

function mapFailureCode(
    status: 'reuse_detected' | 'hijack_detected' | 'expired_idle' | 'expired_absolute' | 'invalid'
): string {
    switch (status) {
        case 'reuse_detected':
            return 'SESSION_TOKEN_REUSE_DETECTED';
        case 'hijack_detected':
            return 'SESSION_HIJACK_DETECTED';
        case 'expired_idle':
            return 'SESSION_IDLE_EXPIRED';
        case 'expired_absolute':
            return 'SESSION_ABSOLUTE_EXPIRED';
        default:
            return 'SESSION_INVALID';
    }
}

export async function POST(request: Request): Promise<NextResponse> {
    const noStoreHeaders = { 'Cache-Control': 'no-store, max-age=0' };

    try {
        const ctx = await auth.$context;
        const sessionCookieName = ctx.authCookies.sessionToken.name;
        const sessionCookieAttrs = ctx.authCookies.sessionToken.attributes;
        const dontRememberCookieName = ctx.authCookies.dontRememberToken.name;

        const rawCookieValue = extractRawSessionCookieFromRequest(request, sessionCookieName);
        const rawToken = verifyBetterAuthSignedCookie(rawCookieValue, ctx.secret);

        if (!rawToken) {
            const res = NextResponse.json(
                { ok: false, code: 'SESSION_INVALID', error: 'Token sesi tidak valid.' },
                { status: 401, headers: noStoreHeaders }
            );
            clearSessionCookies(res, sessionCookieName);
            return res;
        }

        const net = extractNetworkContext(request.headers);
        const tokenPrefix = hashSessionToken(rawToken).slice(0, 12);
        const rl = await rateLimit(`session-rotate:${net.ipAddress ?? 'unknown'}:${tokenPrefix}`, {
            limit: 30,
            windowMs: 60 * 1000,
            failClosed: true,
        });

        if (!rl.success) {
            const retryAfter = rl.resetTime
                ? Math.max(1, Math.ceil((rl.resetTime.getTime() - Date.now()) / 1000))
                : 60;
            return NextResponse.json(
                {
                    ok: false,
                    code: 'RATE_LIMITED',
                    error: 'Terlalu banyak permintaan rotasi sesi.',
                },
                {
                    status: 429,
                    headers: { ...noStoreHeaders, 'Retry-After': String(retryAfter) },
                }
            );
        }

        let rawBody: unknown;
        const contentType = request.headers.get('content-type') ?? '';
        if (contentType.includes('application/json')) {
            try {
                const text = await request.text();
                if (text.trim()) {
                    rawBody = JSON.parse(text);
                }
            } catch {
                return NextResponse.json(
                    { ok: false, code: 'BAD_REQUEST', error: 'Payload JSON tidak valid.' },
                    { status: 400, headers: noStoreHeaders }
                );
            }
        }

        const parsedBody = rotateBodySchema.safeParse(rawBody);
        if (!parsedBody.success) {
            return NextResponse.json(
                { ok: false, code: 'BAD_REQUEST', error: 'Parameter rotasi sesi tidak valid.' },
                { status: 400, headers: noStoreHeaders }
            );
        }

        const headerFingerprint = request.headers.get('x-device-fingerprint')?.trim();
        if (headerFingerprint && (headerFingerprint.length < 8 || headerFingerprint.length > 128)) {
            return NextResponse.json(
                {
                    ok: false,
                    code: 'BAD_REQUEST',
                    error: 'Format sidik jari perangkat tidak valid.',
                },
                { status: 400, headers: noStoreHeaders }
            );
        }

        const deviceFingerprint = parsedBody.data?.deviceFingerprint ?? headerFingerprint;

        const result = await rotateSessionToken({
            presentedToken: rawToken,
            headers: request.headers,
            deviceFingerprint,
            force: parsedBody.data?.force,
            requireFingerprintIfBound: true,
        });

        if (
            result.status === 'rotated' ||
            result.status === 'grace_forwarded' ||
            result.status === 'skipped_recent'
        ) {
            const res = NextResponse.json(
                {
                    ok: true,
                    rotated: result.status === 'rotated',
                    grace: result.status === 'grace_forwarded',
                    idleExpiresAt: result.idleExpiresAt,
                    absoluteExpiresAt: result.absoluteExpiresAt,
                },
                { status: 200, headers: noStoreHeaders }
            );

            if (result.newToken) {
                const isDontRemember = hasDontRememberCookie(request, dontRememberCookieName);
                const remainingAbsSeconds = result.absoluteExpiresAt
                    ? Math.max(1, Math.floor((result.absoluteExpiresAt - Date.now()) / 1000))
                    : SESSION_ABSOLUTE_MAX_AGE_SECONDS;

                res.cookies.set(
                    sessionCookieName,
                    signBetterAuthCookieValue(result.newToken, ctx.secret),
                    {
                        httpOnly: sessionCookieAttrs.httpOnly ?? true,
                        sameSite:
                            (sessionCookieAttrs.sameSite as
                                | 'lax'
                                | 'strict'
                                | 'none'
                                | undefined) ?? 'lax',
                        path: sessionCookieAttrs.path ?? '/',
                        secure:
                            typeof sessionCookieAttrs.secure === 'boolean'
                                ? sessionCookieAttrs.secure
                                : process.env.NODE_ENV === 'production',
                        ...(sessionCookieAttrs.domain ? { domain: sessionCookieAttrs.domain } : {}),
                        ...(isDontRemember ? {} : { maxAge: remainingAbsSeconds }),
                    }
                );
            }

            return res;
        }

        const res = NextResponse.json(
            {
                ok: false,
                code: mapFailureCode(result.status),
                error: result.reason ?? 'Sesi berakhir atau tidak valid.',
            },
            { status: 401, headers: noStoreHeaders }
        );
        clearSessionCookies(res, sessionCookieName);
        return res;
    } catch (error) {
        securityLogger.error(
            'Unexpected error during session token rotation',
            error instanceof Error ? error : new Error(String(error))
        );
        return NextResponse.json(
            { ok: false, code: 'INTERNAL_ERROR', error: 'Gagal memproses rotasi sesi.' },
            { status: 500, headers: noStoreHeaders }
        );
    }
}
