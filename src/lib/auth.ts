import { render } from '@react-email/render';
import { betterAuth } from 'better-auth';
import { nextCookies } from 'better-auth/next-js';
import { captcha, twoFactor } from 'better-auth/plugins';
import { Resend } from 'resend';
import { pool } from '@/lib/db/db';
import { ResetPasswordEmail } from './emails/reset-password-email';
import { VerificationEmail } from './emails/verification-email';
import { redis } from './redis';
import { logAuthEvent } from './security/auth-audit.service';
import { recordSessionBaseline } from './security/session-anomaly.service';
import { readSecondaryStorageWithRotation } from './security/session-rotation.service';
import {
    enforceAbsoluteSessionLifetime,
    SESSION_ABSOLUTE_MAX_AGE_SECONDS,
} from './session-lifetime';

const resend = new Resend(process.env.RESEND_API_KEY || 're_placeholder_secret');

export const auth = betterAuth({
    baseURL: process.env.BETTER_AUTH_URL || 'http://localhost:3000',
    trustedOrigins: [
        'http://localhost:3000',
        'http://127.0.0.1:3000',
        'http://localhost:8000',
        'http://127.0.0.1:8000',
        'https://mtms-app.credea.biz.id',
        ...(process.env.BETTER_AUTH_URL ? [process.env.BETTER_AUTH_URL] : []),
        ...(process.env.NEXT_PUBLIC_APP_URL ? [process.env.NEXT_PUBLIC_APP_URL] : []),
    ].filter(Boolean),
    database: pool,
    advanced: {
        ipAddress: {
            ipAddressHeaders: ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip'],
            trustedProxies: ['127.0.0.1/32', '::1/128'],
        },
    },
    emailAndPassword: {
        enabled: true,
        requireEmailVerification: false,
        sendResetPassword: async ({ user, url }) => {
            const emailHtml = await render(ResetPasswordEmail({ url }));

            await resend.emails.send({
                from: 'noreply@mtms-app.credea.biz.id',
                to: user.email,
                subject: 'Reset Password MTMS',
                html: emailHtml,
            });
        },
    },
    emailVerification: {
        sendOnSignUp: true,
        autoSignInAfterVerification: true,
        sendVerificationEmail: async ({ user, url }) => {
            const emailHtml = await render(VerificationEmail({ url }));

            await resend.emails.send({
                from: 'noreply@mtms-app.credea.biz.id',
                to: user.email,
                subject: 'Verifikasi Email Anda untuk MTMS',
                html: emailHtml,
            });
        },
    },
    session: {
        modelName: 'auth.session',
        expiresIn: SESSION_ABSOLUTE_MAX_AGE_SECONDS, // Absolute 10-hour maximum session lifetime.
        updateAge: 0, // Sliding idle timeout and rotation are managed server-side with hard 10h cap.
        disableSessionRefresh: true,
    },
    secondaryStorage: {
        get: async (key) => {
            return readSecondaryStorageWithRotation(key);
        },
        set: async (key, value, ttl) => {
            if (ttl) {
                await redis.set(key, value, 'EX', ttl);
            } else {
                await redis.set(key, value);
            }
        },
        delete: async (key) => {
            await redis.del(key);
        },
        getAndDelete: async (key) => {
            const value = await redis.get(key);
            await redis.del(key);
            return value;
        },
        increment: async (key: string, ttl?: number) => {
            const result = await redis.incr(key);
            if (ttl) {
                await redis.expire(key, ttl);
            }
            return result;
        },
    },
    plugins: [
        twoFactor({
            issuer: 'MTMS',
            twoFactorTable: 'auth.twoFactor',
        }),
        captcha({
            provider: 'cloudflare-turnstile',
            secretKey: process.env.TURNSTILE_SECRET_KEY ?? '',
            endpoints: ['/sign-in/email', '/sign-up/email'],
            allowedHostnames: ['mtms-app.credea.biz.id', 'localhost', '127.0.0.1'],
        }),
        nextCookies(),
    ],
    user: {
        modelName: 'auth.user',
        additionalFields: {
            nik: {
                type: 'string',
                required: true,
            },
            is_active: {
                type: 'boolean',
                required: false,
            },
            api_key: {
                type: 'string',
                required: false,
            },
            appr_api: {
                type: 'boolean',
                required: false,
                defaultValue: false,
            },
            twoFactorEnabled: {
                type: 'boolean',
                required: false,
                defaultValue: false,
            },
        },
    },
    account: {
        modelName: 'auth.account',
    },
    verification: {
        modelName: 'auth.verification',
    },

    // ─── Database Hooks ───────────────────────────────────────────────
    databaseHooks: {
        session: {
            create: {
                /**
                 * Prevent sign-in for inactive users and enforce single active session.
                 * Intercept session creation to check if user is active.
                 */
                before: async (session) => {
                    if (session.userId) {
                        const result = await pool.query({
                            name: 'auth-check-user-active',
                            text: 'SELECT is_active, nik FROM auth."user" WHERE id = $1',
                            values: [session.userId],
                        });
                        const row = result.rows[0];
                        // If is_active is null, false, or anything other than true, block it
                        if (row && row.is_active !== true) {
                            await logAuthEvent({
                                userId: session.userId,
                                nik: row?.nik,
                                eventType: 'LOGIN_BLOCKED_INACTIVE',
                                status: 'BLOCKED',
                                reason: 'Akun dinonaktifkan oleh administrator',
                            });
                            throw new Error(
                                'Akun Anda tidak aktif. Silakan hubungi administrator untuk mengaktifkan akun.'
                            );
                        }

                        // Enforce single active session invariant:
                        // Invalidate previous sessions in Redis secondaryStorage & PostgreSQL
                        try {
                            const prevSessionsKey = `active-sessions-${session.userId}`;
                            const prevTokensRaw = await redis.get(prevSessionsKey);
                            if (prevTokensRaw) {
                                try {
                                    const prevTokens: Array<{ token: string }> =
                                        JSON.parse(prevTokensRaw);
                                    const keysToDelete = prevTokens
                                        .map((t) => t.token)
                                        .filter(Boolean);
                                    if (keysToDelete.length > 0) {
                                        await redis.del(...keysToDelete);
                                    }
                                } catch {
                                    // ignore json parse error
                                }
                                await redis.del(prevSessionsKey);
                            }
                            const delResult = await pool.query({
                                name: 'auth-delete-user-sessions',
                                text: 'DELETE FROM auth.session WHERE "userId" = $1',
                                values: [session.userId],
                            });
                            if ((delResult.rowCount ?? 0) > 0) {
                                await logAuthEvent({
                                    userId: session.userId,
                                    nik: row?.nik,
                                    eventType: 'LOGOUT_FORCE_KICK',
                                    status: 'SUCCESS',
                                    reason: 'Sesi sebelumnya diakhiri karena login baru terdeteksi (single-session policy)',
                                });
                            }
                        } catch {
                            // Silently continue if session revocation encountered an issue
                        }
                    }
                    return { data: enforceAbsoluteSessionLifetime(session) };
                },
                after: async (session) => {
                    if (session.userId) {
                        try {
                            const res = await pool.query({
                                name: 'auth-get-user-nik-by-id',
                                text: 'SELECT nik FROM auth."user" WHERE id = $1',
                                values: [session.userId],
                            });
                            const userNik = res.rows[0]?.nik;
                            await logAuthEvent({
                                userId: session.userId,
                                nik: userNik,
                                eventType: 'LOGIN_SUCCESS',
                                status: 'SUCCESS',
                                reason: 'Autentikasi sesi berhasil dibuat',
                            });

                            if (session.id) {
                                try {
                                    const { headers } = await import('next/headers');
                                    const reqHeaders = await headers();
                                    await recordSessionBaseline(session.id, {
                                        userId: session.userId,
                                        nik: userNik ?? '',
                                        headers: reqHeaders,
                                        absoluteExpiresAtMs: session.expiresAt
                                            ? new Date(session.expiresAt).getTime()
                                            : undefined,
                                    });
                                } catch {
                                    // Non-blocking in non-request environments
                                }
                            }
                        } catch {
                            // Non-blocking
                        }
                    }
                },
            },
        },
    },
});
