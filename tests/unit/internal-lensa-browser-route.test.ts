import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetSessionUser = vi.fn();
const mockGetWorkerBrowserSnapshot = vi.fn();

vi.mock('@/lib/auth-server', () => ({
    getSessionUser: () => mockGetSessionUser(),
}));

vi.mock('@/lib/workers/worker-client', () => ({
    getWorkerBrowserSnapshot: () => mockGetWorkerBrowserSnapshot(),
}));

describe('GET /api/internal/lensa-browser', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.unstubAllEnvs();
        mockGetWorkerBrowserSnapshot.mockResolvedValue({
            pid: 9001,
            contexts: 1,
            connected: true,
            updatedAt: 1700000000,
        });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('returns 403 for unauthenticated external proxy requests', async () => {
        mockGetSessionUser.mockRejectedValueOnce(new Error('Unauthorized'));
        const { GET } = await import('@/app/api/internal/lensa-browser/route');
        const req = new Request('https://mtms-app.credea.biz.id/api/internal/lensa-browser', {
            headers: {
                host: 'mtms-app.credea.biz.id',
                'cf-connecting-ip': '203.0.113.55',
            },
        });
        const res = await GET(req);
        expect(res.status).toBe(403);
    });

    it('returns 403 for authenticated Staff on external requests', async () => {
        mockGetSessionUser.mockResolvedValueOnce({
            nik: 'STAFF1',
            isStaff: true,
            isSuperUser: false,
            role: 'Staff',
            roleKey: 'STAFF_GUDANG',
            warehouseIds: [1],
            permissions: [],
        });
        const { GET } = await import('@/app/api/internal/lensa-browser/route');
        const req = new Request('https://mtms-app.credea.biz.id/api/internal/lensa-browser', {
            headers: { 'x-forwarded-for': '10.0.0.5' },
        });
        const res = await GET(req);
        expect(res.status).toBe(403);
    });

    it('allows requests with valid INTERNAL_HEALTH_TOKEN bearer token', async () => {
        vi.stubEnv('INTERNAL_HEALTH_TOKEN', 'super-secret-health-token');
        const { GET } = await import('@/app/api/internal/lensa-browser/route');
        const req = new Request('https://mtms-app.credea.biz.id/api/internal/lensa-browser', {
            headers: {
                'cf-connecting-ip': '203.0.113.55',
                authorization: 'Bearer super-secret-health-token',
            },
        });
        const res = await GET(req);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.pid).toBe(9001);
        expect(body.state).toBe('alive');
    });

    it('allows direct localhost requests without proxy headers', async () => {
        const { GET } = await import('@/app/api/internal/lensa-browser/route');
        const req = new Request('http://127.0.0.1:8000/api/internal/lensa-browser', {
            headers: { host: '127.0.0.1:8000' },
        });
        const res = await GET(req);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.state).toBe('alive');
    });
});
