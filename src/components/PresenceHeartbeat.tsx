'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { IDLE_TIMEOUT_MS, resetIdleTimeout } from '@/lib/idle-timeout';
import { getClientDeviceFingerprint } from '@/lib/security/client-fingerprint';
import { SESSION_ROTATION_INTERVAL_SECONDS } from '@/lib/session-lifetime';

const USER_ACTIVITY_EVENTS = [
    'keydown',
    'pointerdown',
    'pointermove',
    'scroll',
    'touchstart',
] as const;

const ACTIVITY_THROTTLE_MS = 1000;
const ROTATION_CHECK_TICK_MS = 60 * 1000;
const ROTATION_INTERVAL_MS = SESSION_ROTATION_INTERVAL_SECONDS * 1000;
const LAST_ROTATION_STORAGE_KEY = 'mtms:session_last_rotated_at';

function readStoredRotationTimestamp(): number {
    try {
        const raw = window.sessionStorage.getItem(LAST_ROTATION_STORAGE_KEY);
        const parsed = raw ? Number(raw) : Number.NaN;
        if (Number.isFinite(parsed) && parsed > 0) {
            return parsed;
        }
    } catch {
        // Storage disabled or SSR edge
    }
    const now = Date.now();
    writeStoredRotationTimestamp(now);
    return now;
}

function writeStoredRotationTimestamp(ts: number): void {
    try {
        window.sessionStorage.setItem(LAST_ROTATION_STORAGE_KEY, String(ts));
    } catch {
        // Ignore storage errors
    }
}

function mapRotateFailureRedirect(code?: string): string {
    switch (code) {
        case 'SESSION_TOKEN_REUSE_DETECTED':
        case 'SESSION_HIJACK_DETECTED':
            return '/auth/login?reason=hijack_prevented';
        case 'SESSION_IDLE_EXPIRED':
            return '/auth/login?reason=idle';
        default:
            return '/auth/login?reason=expired';
    }
}

async function signOutAndRedirect(router: ReturnType<typeof useRouter>): Promise<void> {
    try {
        const { logoutUser } = await import('@/app/auth/login/_actions/login-actions');
        await logoutUser('LOGOUT_TIMEOUT');
    } catch {
        // Silently continue if logout action fails
    }
    try {
        const { authClient } = await import('@/lib/auth-client');
        await authClient.signOut();
    } catch {
        // Continue to redirect
    }
    try {
        window.sessionStorage.removeItem(LAST_ROTATION_STORAGE_KEY);
    } catch {
        // Ignore
    }
    router.replace('/auth/login?reason=idle');
}

/**
 * PresenceHeartbeat / Sliding Idle & Rotating Session Synchronizer
 *
 * - Tracks genuine user DOM input timestamps (immune to laptop sleep / throttled background timers).
 * - Signs out immediately after 30 minutes of inactivity (including upon tab wake-up).
 * - Rotates the HttpOnly session token every 5 minutes only when user activity occurred,
 *   attaching the cached client device fingerprint for session binding verification.
 */
export function PresenceHeartbeat() {
    const router = useRouter();
    const stoppedRef = useRef(false);

    useEffect(() => {
        if (stoppedRef.current) return;

        let isSigningOut = false;
        let isRotating = false;
        let lastActivityAt = Date.now();
        let lastThrottleAt = 0;
        let lastRotationSuccessAt = readStoredRotationTimestamp();
        let deviceFingerprint: string | null = null;
        let idleTimeout: ReturnType<typeof setTimeout>;
        let rotationTick: ReturnType<typeof setInterval>;

        void getClientDeviceFingerprint()
            .then((fp) => {
                deviceFingerprint = fp.fingerprint;
            })
            .catch(() => {
                // Non-blocking fallback
            });

        const triggerIdleSignOut = () => {
            if (isSigningOut) return;
            isSigningOut = true;
            clearTimeout(idleTimeout);
            clearInterval(rotationTick);
            void signOutAndRedirect(router).catch(() => {
                window.location.assign('/auth/login?reason=idle');
            });
        };

        const scheduleRemainingIdleTimeout = () => {
            clearTimeout(idleTimeout);
            if (isSigningOut) return;

            const elapsed = Date.now() - lastActivityAt;
            if (elapsed >= IDLE_TIMEOUT_MS) {
                triggerIdleSignOut();
                return;
            }

            const remainingMs = IDLE_TIMEOUT_MS - elapsed;
            idleTimeout = resetIdleTimeout(triggerIdleSignOut, remainingMs);
        };

        const maybeRotateSession = async () => {
            if (isSigningOut || isRotating || document.visibilityState !== 'visible') {
                return;
            }

            const now = Date.now();
            if (now - lastActivityAt >= IDLE_TIMEOUT_MS) {
                triggerIdleSignOut();
                return;
            }

            const hasNewActivitySinceRotation = lastActivityAt > lastRotationSuccessAt;
            const dueForRotation = now - lastRotationSuccessAt >= ROTATION_INTERVAL_MS;
            if (!hasNewActivitySinceRotation || !dueForRotation) {
                return;
            }

            isRotating = true;
            try {
                const headers: Record<string, string> = {
                    'Content-Type': 'application/json',
                };
                if (deviceFingerprint) {
                    headers['x-device-fingerprint'] = deviceFingerprint;
                }

                const response = await fetch('/api/auth/session/rotate', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers,
                    body: JSON.stringify(deviceFingerprint ? { deviceFingerprint } : {}),
                });

                if (response.status === 401) {
                    const body = (await response.json().catch(() => ({}))) as { code?: string };
                    isSigningOut = true;
                    clearTimeout(idleTimeout);
                    clearInterval(rotationTick);
                    window.location.assign(mapRotateFailureRedirect(body.code));
                    return;
                }

                if (response.ok) {
                    const updatedTs = Date.now();
                    lastRotationSuccessAt = updatedTs;
                    writeStoredRotationTimestamp(updatedTs);
                }
            } catch {
                // Transient network error: retry on next tick without blocking active work
            } finally {
                isRotating = false;
            }
        };

        const recordUserActivity = () => {
            if (isSigningOut || document.visibilityState !== 'visible') return;
            const now = Date.now();
            if (now - lastThrottleAt < ACTIVITY_THROTTLE_MS) return;
            lastThrottleAt = now;
            lastActivityAt = now;
            scheduleRemainingIdleTimeout();
        };

        const handleVisibilityChange = () => {
            if (document.visibilityState === 'visible') {
                const elapsed = Date.now() - lastActivityAt;
                if (elapsed >= IDLE_TIMEOUT_MS) {
                    triggerIdleSignOut();
                    return;
                }
                scheduleRemainingIdleTimeout();
                void maybeRotateSession();
            }
        };

        for (const eventName of USER_ACTIVITY_EVENTS) {
            window.addEventListener(eventName, recordUserActivity, { passive: true });
        }
        document.addEventListener('visibilitychange', handleVisibilityChange);
        scheduleRemainingIdleTimeout();
        rotationTick = setInterval(() => {
            void maybeRotateSession();
        }, ROTATION_CHECK_TICK_MS);

        return () => {
            clearTimeout(idleTimeout);
            clearInterval(rotationTick);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
            for (const eventName of USER_ACTIVITY_EVENTS) {
                window.removeEventListener(eventName, recordUserActivity);
            }
        };
    }, [router]);

    return null;
}
