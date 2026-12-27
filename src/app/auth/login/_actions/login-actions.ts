'use server';

import { verifyPassword } from 'better-auth/crypto';
import { sql } from 'kysely';
import { headers } from 'next/headers';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-server';
import { db } from '@/lib/db/db';
import { actionLogger, securityLogger } from '@/lib/logger';
import { clearUserPresence, getPresenceIndexKey } from '@/lib/presence';
import { redis } from '@/lib/redis';
import { logAuthEvent } from '@/lib/security/auth-audit.service';
import { rateLimit } from '@/lib/security/rate-limit';

const emailSchema = z.string().trim().email();
const revokeSchema = z.object({
    email: z.string().trim().email(),
    password: z.string().min(1).max(256),
});

async function getClientIpSafe(): Promise<string> {
    try {
        const reqHeaders = await headers();
        return (
            reqHeaders.get('cf-connecting-ip') ||
            reqHeaders.get('x-real-ip') ||
            reqHeaders.get('x-forwarded-for')?.split(',')[0]?.trim() ||
            'unknown'
        );
    } catch {
        return 'unknown';
    }
}

export async function precheckLogin(email: string, turnstileToken: string) {
    // Better Auth performs the authoritative Siteverify check on /sign-in/email.
    // Do not consume this single-use token here: doing so makes sign-in fail.
    const parsedToken = z.string().trim().min(1).max(2048).safeParse(turnstileToken);
    if (!parsedToken.success) return { status: 'turnstile_failed' as const };

    const parsed = emailSchema.safeParse(email);
    if (!parsed.success) return { status: 'error' };
    const normalizedEmail = parsed.data;

    const clientIp = await getClientIpSafe();
    const [ipRate, emailRate] = await Promise.all([
        rateLimit(`login_precheck_ip:${clientIp}`, {
            limit: 25,
            windowMs: 60000,
            failClosed: true,
        }),
        rateLimit(`login_precheck:${normalizedEmail.toLowerCase()}`, {
            limit: 10,
            windowMs: 60000,
            failClosed: true,
        }),
    ]);
    if (!ipRate.success || !emailRate.success) {
        return { status: 'rate_limited' };
    }

    try {
        const user = await db
            .selectFrom('auth.user')
            .select(['id', 'nik', 'is_active'])
            .where('email', '=', normalizedEmail)
            .executeTakeFirst();

        if (!user) {
            return { status: 'not_found' };
        }

        if (user.is_active !== true) {
            return { status: 'inactive' };
        }

        // 1. Check if user is actively online in Redis presence
        if (user.nik) {
            const isOnline = await redis.get(getPresenceIndexKey(user.nik));
            if (isOnline === '1') {
                return { status: 'active_session_exists' };
            }
        }

        // 2. Check if user has unexpired active sessions stored in Redis
        if (user.id) {
            const sessionsRaw = await redis.get(`active-sessions-${user.id}`);
            if (sessionsRaw) {
                try {
                    const sessions: Array<{ token: string; expiresAt?: number }> =
                        JSON.parse(sessionsRaw);
                    const now = Date.now();
                    const validSessions = sessions.filter((s) => !s.expiresAt || s.expiresAt > now);
                    if (validSessions.length > 0) {
                        return { status: 'active_session_exists' };
                    }
                } catch {
                    // ignore JSON parse error
                }
            }

            // 3. Check if user has active sessions in database
            try {
                const activeSessionResult = await sql<{ id: string }>`
                    SELECT id FROM auth.session
                    WHERE "userId" = ${user.id} AND "expiresAt" > NOW()
                    LIMIT 1
                `.execute(db);
                if (activeSessionResult.rows.length > 0) {
                    return { status: 'active_session_exists' };
                }
            } catch (dbErr: unknown) {
                actionLogger.warn(
                    'Notice when querying DB session:',
                    dbErr instanceof Error ? dbErr : new Error(String(dbErr))
                );
            }
        }

        return { status: 'ok' };
    } catch (error) {
        actionLogger.error(
            'Error prechecking login:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { status: 'error' };
    }
}

export async function revokeAllUserSessions(email: string, password: string) {
    const parsed = revokeSchema.safeParse({ email, password });
    if (!parsed.success) return { success: false };

    const normalizedEmail = parsed.data.email;
    const clientIp = await getClientIpSafe();
    const [ipRate, emailRate] = await Promise.all([
        rateLimit(`login_revoke_ip:${clientIp}`, {
            limit: 10,
            windowMs: 300000,
            failClosed: true,
        }),
        rateLimit(`login_revoke:${normalizedEmail.toLowerCase()}`, {
            limit: 5,
            windowMs: 300000,
            failClosed: true,
        }),
    ]);
    if (!ipRate.success || !emailRate.success) return { success: false };

    try {
        const user = await db
            .selectFrom('auth.user')
            .select(['id', 'nik', 'is_active'])
            .where('email', '=', normalizedEmail)
            .executeTakeFirst();

        if (!user || user.is_active !== true) return { success: false };

        const credentialAccount = await db
            .selectFrom('auth.account')
            .select(['password'])
            .where('userId', '=', user.id)
            .where('providerId', '=', 'credential')
            .executeTakeFirst();

        if (!credentialAccount?.password) {
            securityLogger.warn(
                'Session revocation rejected: credential account missing',
                undefined,
                { userId: user.id, clientIp }
            );
            return { success: false };
        }

        const isValidPassword = await verifyPassword({
            hash: credentialAccount.password,
            password: parsed.data.password,
        });
        if (!isValidPassword) {
            securityLogger.warn('Session revocation rejected: invalid password', undefined, {
                userId: user.id,
                clientIp,
            });
            return { success: false };
        }

        // 1. Clear presence from Redis so presence check passes cleanly
        if (user.nik) {
            await clearUserPresence(redis, user.nik);
        }

        // 2. Invalidate Better Auth sessions in Redis secondaryStorage
        if (user.id) {
            const sessionsKey = `active-sessions-${user.id}`;
            const sessionsRaw = await redis.get(sessionsKey);
            if (sessionsRaw) {
                try {
                    const sessions: Array<{ token: string }> = JSON.parse(sessionsRaw);
                    const tokens = sessions.map((s) => s.token).filter(Boolean);
                    if (tokens.length > 0) {
                        await redis.del(...tokens);
                    }
                } catch {
                    // ignore JSON error
                }
                await redis.del(sessionsKey);
            }

            // 3. Purge sessions from auth.session database table
            try {
                await sql`DELETE FROM auth.session WHERE "userId" = ${user.id}`.execute(db);
            } catch (dbErr: unknown) {
                actionLogger.warn(
                    'Notice when revoking DB session:',
                    dbErr instanceof Error ? dbErr : new Error(String(dbErr))
                );
            }
        }

        return { success: true };
    } catch (error) {
        actionLogger.error(
            'Error revoking sessions:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false };
    }
}

/**
 * Clear current user's presence upon explicit sign-out or idle timeout
 * and write an audit log event.
 */
export async function logoutUser(reason: 'LOGOUT_MANUAL' | 'LOGOUT_TIMEOUT' = 'LOGOUT_MANUAL') {
    try {
        const session = await getSessionUser();
        if (session.nik) {
            await clearUserPresence(redis, session.nik);

            let ipAddress: string | null = null;
            let userAgent: string | null = null;
            try {
                const reqHeaders = await headers();
                ipAddress =
                    reqHeaders.get('cf-connecting-ip') ||
                    reqHeaders.get('x-forwarded-for')?.split(',')[0]?.trim() ||
                    reqHeaders.get('x-real-ip');
                userAgent = reqHeaders.get('user-agent');
            } catch {
                // Ignore headers error in test / non-request environments
            }

            let userId: string | null = session.userId ?? null;
            if (!userId) {
                try {
                    const dbUser = await db
                        .selectFrom('auth.user')
                        .select('id')
                        .where('nik', '=', session.nik)
                        .executeTakeFirst();
                    userId = dbUser?.id ?? null;
                } catch {
                    // Ignore DB lookup error
                }
            }

            await logAuthEvent({
                userId,
                nik: session.nik,
                eventType: reason,
                status: 'SUCCESS',
                reason:
                    reason === 'LOGOUT_MANUAL'
                        ? 'Pengguna keluar secara manual'
                        : 'Sesi diakhiri karena batas waktu idle terlewati',
                ipAddress,
                userAgent,
            });
        }
    } catch {
        // Silently ignore if session is already invalid
    }
}
