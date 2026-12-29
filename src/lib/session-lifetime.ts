export const SESSION_ABSOLUTE_MAX_AGE_SECONDS = 10 * 60 * 60;
export const SESSION_IDLE_TIMEOUT_SECONDS = 30 * 60;
export const SESSION_ROTATION_INTERVAL_SECONDS = 5 * 60;
export const SESSION_ROTATION_GRACE_SECONDS = 20;

export const REMEMBERED_SESSION_MAX_AGE_SECONDS = SESSION_ABSOLUTE_MAX_AGE_SECONDS;
/** @deprecated Aligned with SESSION_ABSOLUTE_MAX_AGE_SECONDS; idle expiration is enforced at 30 minutes. */
export const UNREMEMBERED_SESSION_MAX_AGE_SECONDS = SESSION_ABSOLUTE_MAX_AGE_SECONDS;

/**
 * Clamp any Better Auth session expiry that exceeds the 10-hour absolute maximum
 * lifetime from initial login while preserving `createdAt`.
 */
export function enforceAbsoluteSessionLifetime<T extends { createdAt: Date; expiresAt: Date }>(
    session: T
): T {
    const currentLifetimeMs = session.expiresAt.getTime() - session.createdAt.getTime();
    const absoluteLimitMs = SESSION_ABSOLUTE_MAX_AGE_SECONDS * 1000;

    if (currentLifetimeMs <= absoluteLimitMs) return session;

    return {
        ...session,
        expiresAt: new Date(session.createdAt.getTime() + absoluteLimitMs),
    };
}
