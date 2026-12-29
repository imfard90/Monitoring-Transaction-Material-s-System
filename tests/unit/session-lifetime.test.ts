import { describe, expect, it } from 'vitest';
import {
    enforceAbsoluteSessionLifetime,
    REMEMBERED_SESSION_MAX_AGE_SECONDS,
    SESSION_ABSOLUTE_MAX_AGE_SECONDS,
    SESSION_IDLE_TIMEOUT_SECONDS,
    SESSION_ROTATION_GRACE_SECONDS,
    SESSION_ROTATION_INTERVAL_SECONDS,
} from '@/lib/session-lifetime';

describe('absolute session lifetime and sliding parameters', () => {
    const createdAt = new Date('2026-01-01T00:00:00.000Z');

    it('clamps any session exceeding 10 hours to ten hours from initial login time', () => {
        const session = {
            createdAt,
            expiresAt: new Date(createdAt.getTime() + 24 * 60 * 60 * 1000),
            id: 'session-1',
        };

        const result = enforceAbsoluteSessionLifetime(session);

        expect(result.expiresAt).toEqual(
            new Date(createdAt.getTime() + SESSION_ABSOLUTE_MAX_AGE_SECONDS * 1000)
        );
        expect(result.createdAt).toBe(createdAt);
        expect(result.id).toBe('session-1');
    });

    it('leaves sessions at or below the 10-hour absolute expiry unchanged', () => {
        const session = {
            createdAt,
            expiresAt: new Date(createdAt.getTime() + SESSION_ABSOLUTE_MAX_AGE_SECONDS * 1000),
        };

        expect(enforceAbsoluteSessionLifetime(session)).toBe(session);
    });

    it('does not extend a session on repeated enforcement', () => {
        const session = {
            createdAt,
            expiresAt: new Date(createdAt.getTime() + 24 * 60 * 60 * 1000),
        };

        const first = enforceAbsoluteSessionLifetime(session);
        const second = enforceAbsoluteSessionLifetime(first);

        expect(second.expiresAt).toEqual(first.expiresAt);
    });

    it('defines 30-minute idle timeout, 5-minute rotation interval, 20s grace, and 10h absolute cap', () => {
        expect(SESSION_IDLE_TIMEOUT_SECONDS).toBe(30 * 60);
        expect(SESSION_ROTATION_INTERVAL_SECONDS).toBe(5 * 60);
        expect(SESSION_ROTATION_GRACE_SECONDS).toBe(20);
        expect(SESSION_ABSOLUTE_MAX_AGE_SECONDS).toBe(10 * 60 * 60);
        expect(REMEMBERED_SESSION_MAX_AGE_SECONDS).toBe(10 * 60 * 60);
    });
});
