import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockExec = vi.fn();
const mockMulti = vi.fn(() => ({
    incr: vi.fn().mockReturnThis(),
    expire: vi.fn().mockReturnThis(),
    exec: mockExec,
}));

vi.mock('@/lib/redis', () => ({
    redis: {
        multi: mockMulti,
    },
}));

vi.mock('@/lib/logger', () => ({
    actionLogger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    securityLogger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const { rateLimit } = await import('@/lib/security/rate-limit');

describe('@/lib/security/rate-limit', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('allows requests under limit and blocks above limit', async () => {
        mockExec.mockResolvedValueOnce([
            [null, 1],
            [null, 1],
        ]);
        const okRes = await rateLimit('auth:ip1', { limit: 3, windowMs: 60000, failClosed: true });
        expect(okRes.success).toBe(true);
        expect(okRes.remaining).toBe(2);

        mockExec.mockResolvedValueOnce([
            [null, 4],
            [null, 0],
        ]);
        const blockedRes = await rateLimit('auth:ip1', {
            limit: 3,
            windowMs: 60000,
            failClosed: true,
        });
        expect(blockedRes.success).toBe(false);
        expect(blockedRes.remaining).toBe(0);
    });

    it('fails closed on Redis error when failClosed=true', async () => {
        mockExec.mockRejectedValueOnce(new Error('ECONNREFUSED'));
        const res = await rateLimit('login_revoke:test', {
            limit: 5,
            windowMs: 300000,
            failClosed: true,
        });
        expect(res.success).toBe(false);
        expect(res.remaining).toBe(0);
    });

    it('fails open on Redis error for telemetry by default (failClosed omitted)', async () => {
        mockExec.mockRejectedValueOnce(new Error('ECONNREFUSED'));
        const res = await rateLimit('web-vitals:ip1', 60, 60);
        expect(res.success).toBe(true);
        expect(res.remaining).toBe(60);
    });
});
