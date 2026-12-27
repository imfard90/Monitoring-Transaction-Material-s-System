import crypto from 'node:crypto';
import { headers } from 'next/headers';

/**
 * Resolves headers from explicit Request or Next.js async request context without
 * throwing synchronously outside a request store (e.g., direct handler tests).
 */
export async function resolveRequestHeaders(request?: Request): Promise<Headers> {
    if (request?.headers) return request.headers;
    try {
        return await headers();
    } catch {
        return new Headers();
    }
}

/**
 * Verifies bearer token against `INTERNAL_HEALTH_TOKEN` using constant-time digest comparison.
 */
export function hasValidInternalHealthToken(reqHeaders: Headers): boolean {
    const expected = (process.env.INTERNAL_HEALTH_TOKEN || '').trim();
    if (!expected) return false;

    const authHeader = reqHeaders.get('authorization') || '';
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match) return false;

    const provided = match[1].trim();
    const expectedDigest = crypto.createHash('sha256').update(expected).digest();
    const providedDigest = crypto.createHash('sha256').update(provided).digest();
    return crypto.timingSafeEqual(expectedDigest, providedDigest);
}

/**
 * Returns true only when proxy forwarding headers are absent and the target Host
 * resolves to a loopback address (or no Host header is present in direct tests).
 */
export function isDirectLoopbackRequest(reqHeaders: Headers): boolean {
    if (reqHeaders.get('cf-connecting-ip') || reqHeaders.get('x-forwarded-for')) {
        return false;
    }

    const host = (reqHeaders.get('host') || '').trim().toLowerCase();
    if (!host) return true;

    return /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host);
}
