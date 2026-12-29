import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    buildScmtTokenMetaRecord,
    decryptScmtToken,
    encryptScmtToken,
    normalizeScmtBearerToken,
    parseScmtJwtMetadata,
    selectBestScmtToken,
} from '@/lib/crypto/scmt-token';
import { AuthorizationError } from '@/lib/errors';
import { canManageScmtSync } from '@/lib/policies';
import { createEmptyOverview } from '@/lib/repositories/nte-stock.repository';

function encodeSegment(obj: Record<string, unknown>): string {
    return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function makeFakeJwt(payload: Record<string, unknown>): string {
    return `${encodeSegment({ alg: 'HS256', typ: 'JWT' })}.${encodeSegment(payload)}.fakesig123456`;
}

const mockGetSessionUser = vi.fn();
const mockGetOverview = vi.fn();
const mockListActiveProbeEndpoints = vi.fn();
const mockGetEncryptedToken = vi.fn();
const mockSaveEncryptedToken = vi.fn();
const mockRotateEncryptedToken = vi.fn();
const mockGetSyncConfigMeta = vi.fn();
const mockListRecentRuns = vi.fn();
const mockMarkSyncRunning = vi.fn();
const mockRecordSyncFailure = vi.fn();
const mockIsWorkerActive = vi.fn();
const mockDispatchWorkerJob = vi.fn();
const mockRedisGet = vi.fn();
const mockRedisSet = vi.fn();
const mockRedisDel = vi.fn();

vi.mock('@/lib/auth-server', () => ({
    getSessionUser: () => mockGetSessionUser(),
}));

vi.mock('@/lib/db/db', () => ({
    db: {},
    pool: { query: vi.fn() },
}));

vi.mock('@/lib/logger', () => ({
    actionLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    dbLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/redis', () => ({
    redis: {
        get: (...args: unknown[]) => mockRedisGet(...args),
        set: (...args: unknown[]) => mockRedisSet(...args),
        del: (...args: unknown[]) => mockRedisDel(...args),
    },
}));

vi.mock('@/lib/workers/worker-client', () => ({
    isWorkerActive: () => mockIsWorkerActive(),
    dispatchWorkerJob: (...args: unknown[]) => mockDispatchWorkerJob(...args),
    WORKER_QUEUE_KEY: 'worker:jobs:queue',
    WORKER_HEARTBEAT_KEY: 'worker:heartbeat',
}));

vi.mock('@/lib/repositories/nte-stock.repository', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/repositories/nte-stock.repository')>();
    return {
        ...actual,
        createNteStockRepository: () => ({
            getOverview: (...args: unknown[]) => mockGetOverview(...args),
            listModels: vi.fn(),
            listSerials: vi.fn(),
            getSerialDetail: vi.fn(),
        }),
    };
});

vi.mock('@/lib/repositories/scmt-sync.repository', () => ({
    scmtSyncRepository: {
        listActiveProbeEndpoints: (...args: unknown[]) => mockListActiveProbeEndpoints(...args),
        getEncryptedToken: (...args: unknown[]) => mockGetEncryptedToken(...args),
        saveEncryptedToken: (...args: unknown[]) => mockSaveEncryptedToken(...args),
        rotateEncryptedToken: (...args: unknown[]) => mockRotateEncryptedToken(...args),
        getSyncConfigMeta: (...args: unknown[]) => mockGetSyncConfigMeta(...args),
        listRecentRuns: (...args: unknown[]) => mockListRecentRuns(...args),
        markSyncRunning: (...args: unknown[]) => mockMarkSyncRunning(...args),
        recordSyncFailure: (...args: unknown[]) => mockRecordSyncFailure(...args),
    },
}));

const { verifyScmtTokenLive, rotateActiveScmtTokenFromApi } = await import(
    '@/lib/services/scmt-sync/scmt-sync-service'
);
const { updateScmtTokenAndSyncAction, triggerScmtSyncAction, checkScmtSyncJobStatusAction } =
    await import('@/app/(DashboardLayout)/_actions/nte-scmt-sync-actions');
const { getNteStockOverviewAction } = await import(
    '@/app/(DashboardLayout)/_actions/nte-stock-actions'
);

describe('SCMT Token Crypto & JWT Metadata', () => {
    const prevSecret = process.env.MFA_ENCRYPTION_SECRET;

    beforeEach(() => {
        process.env.MFA_ENCRYPTION_SECRET = 'test-scmt-secret-for-unit-tests-only-32bytes';
    });

    afterEach(() => {
        process.env.MFA_ENCRYPTION_SECRET = prevSecret;
    });

    it('normalizes Bearer prefixes, quotes, and whitespace', () => {
        const jwt = makeFakeJwt({ id: 334196, iat: 1797945062 });
        expect(normalizeScmtBearerToken(`"Bearer   ${jwt} "`)).toBe(jwt);
        expect(normalizeScmtBearerToken(`bearer\n${jwt}`)).toBe(jwt);
    });

    it('decodes non-secret SCMT JWT metadata and rejects malformed tokens', () => {
        const jwt = makeFakeJwt({
            id: 334196,
            role_id: 84,
            warehouse_id: 95987176,
            scheme_login: 'scmt',
            bu_role_id: 232357,
            warehouse_owner_id: 732675901,
            warehouse_owner_value: 'Regular Warehouse TIF',
            iat: 1797945062,
        });

        const meta = parseScmtJwtMetadata(`Bearer ${jwt}`);
        expect(meta.userId).toBe(334196);
        expect(meta.warehouseId).toBe(95987176);
        expect(meta.warehouseOwnerValue).toBe('Regular Warehouse TIF');
        expect(meta.schemeLogin).toBe('scmt');
        expect(meta.iat).toBe(new Date(1797945062 * 1000).toISOString());

        expect(() => parseScmtJwtMetadata('not-a-jwt')).toThrow();
        expect(() => parseScmtJwtMetadata('aaa.bbb')).toThrow();
    });

    it('encrypts and decrypts with AES-256-GCM and rejects tampered ciphertext', () => {
        const jwt = makeFakeJwt({ id: 334196, warehouse_owner_value: 'Regular Warehouse TIF' });
        const encrypted = encryptScmtToken(`Bearer ${jwt}`);

        expect(encrypted.split(':')).toHaveLength(3);
        expect(decryptScmtToken(encrypted)).toBe(jwt);

        const parts = encrypted.split(':');
        const tamperedTag = parts[1].replace(/^./, parts[1][0] === 'a' ? 'b' : 'a');
        expect(() => decryptScmtToken(`${parts[0]}:${tamperedTag}:${parts[2]}`)).toThrow();
    });

    it('prefers SCMT API session tokens without exp over 1-hour login JWTs', () => {
        const loginJwt = makeFakeJwt({
            id: 334196,
            warehouse_id: 88720812,
            iat: 1798552689,
            exp: 1798556289,
        });
        const sessionJwt = makeFakeJwt({
            id: 334196,
            warehouse_id: 88720812,
            iat: 1798553267,
        });
        const newerSessionJwt = makeFakeJwt({
            id: 334196,
            warehouse_id: 88720812,
            iat: 1798554000,
        });

        const upgraded = selectBestScmtToken(loginJwt, ['invalid', sessionJwt, newerSessionJwt]);
        expect(upgraded.upgraded).toBe(true);
        expect(upgraded.token).toBe(newerSessionJwt);
        expect(upgraded.metadata.exp).toBeNull();
        expect(buildScmtTokenMetaRecord(upgraded.metadata).exp).toBeNull();

        // Never downgrades a non-expiring session token back to a short-lived login token
        const keepSession = selectBestScmtToken(sessionJwt, [loginJwt]);
        expect(keepSession.upgraded).toBe(false);
        expect(keepSession.token).toBe(sessionJwt);
    });
});

describe('SCMT Sync RBAC Policy (canManageScmtSync)', () => {
    it('allows SuperUser and Pejabat with policy:manage while blocking Staff, Teknisi, and TL_SA', () => {
        expect(
            canManageScmtSync({
                nik: '906627',
                role: 'SuperUser',
                isSuperUser: true,
                warehouseIds: [],
                isStaff: false,
                permissions: ['*'],
            })
        ).toBe(true);

        expect(
            canManageScmtSync({
                nik: '880001',
                role: 'Manager',
                roleKey: 'PEJABAT_BRANCH',
                warehouseIds: [1, 2],
                isStaff: false,
                permissions: ['stock:view', 'reference:sync', 'policy:manage'],
            })
        ).toBe(true);

        expect(
            canManageScmtSync({
                nik: '770001',
                role: 'Staff',
                roleKey: 'STAFF_GUDANG',
                warehouseIds: [1],
                isStaff: true,
                permissions: ['stock:view', 'reference:sync'],
            })
        ).toBe(false);

        expect(
            canManageScmtSync({
                nik: '770002',
                role: 'Teknisi',
                roleKey: 'TEKNISI',
                warehouseIds: [1],
                isStaff: false,
                permissions: ['stock:view'],
            })
        ).toBe(false);

        expect(
            canManageScmtSync({
                nik: '770003',
                role: 'Supervisor',
                roleKey: 'TL_SA',
                warehouseIds: [1],
                isStaff: false,
                permissions: ['stock:view', 'technicians:manage'],
            })
        ).toBe(false);
    });
});

describe('SCMT Token Live Probe, Update Actions, and Fail-Closed Visibility', () => {
    const prevSecret = process.env.MFA_ENCRYPTION_SECRET;
    const origFetch = globalThis.fetch;

    beforeEach(() => {
        vi.clearAllMocks();
        process.env.MFA_ENCRYPTION_SECRET = 'test-scmt-secret-for-unit-tests-only-32bytes';
        mockListActiveProbeEndpoints.mockResolvedValue([
            { addressName: 'tif_district_lamongan_wh', owner: 'tif', scmtLocationId: 95987176 },
            { addressName: 'ta_so_ccan_gresik_wh', owner: 'telkom', scmtLocationId: 88795797 },
        ]);
        mockRedisGet.mockResolvedValue(null);
        mockRedisSet.mockResolvedValue('OK');
        mockRedisDel.mockResolvedValue(1);
        mockIsWorkerActive.mockResolvedValue(true);
        mockDispatchWorkerJob.mockResolvedValue(true);
    });

    afterEach(() => {
        globalThis.fetch = origFetch;
        process.env.MFA_ENCRYPTION_SECRET = prevSecret;
    });

    it('rejects HTTP 401/403 from SCMT before saving encrypted token', async () => {
        const jwt = makeFakeJwt({ id: 334196, warehouse_id: 95987176 });
        globalThis.fetch = vi
            .fn()
            .mockResolvedValue(new Response('{}', { status: 401 })) as unknown as typeof fetch;

        mockGetSessionUser.mockResolvedValue({
            nik: '906627',
            role: 'SuperUser',
            isSuperUser: true,
            warehouseIds: [],
            isStaff: false,
            permissions: ['*'],
        });

        const probe = await verifyScmtTokenLive(jwt);
        expect(probe.ok).toBe(false);
        if (!probe.ok) {
            expect(probe.authRejected).toBe(true);
        }

        const actionRes = await updateScmtTokenAndSyncAction({ token: jwt, mode: 'incremental' });
        expect(actionRes.success).toBe(false);
        expect(mockSaveEncryptedToken).not.toHaveBeenCalled();
        expect(mockDispatchWorkerJob).not.toHaveBeenCalled();
    });

    it('saves encrypted token and queues sync:scmt-nte job when both TIF and TELKOM probes succeed', async () => {
        const jwt = makeFakeJwt({
            id: 334196,
            warehouse_id: 95987176,
            warehouse_owner_value: 'Regular Warehouse TIF',
            iat: 1797945062,
        });
        globalThis.fetch = vi.fn().mockImplementation(
            async () =>
                new Response(JSON.stringify({ body: [{ serial_number: 'SN1' }] }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                })
        ) as unknown as typeof fetch;

        mockGetSessionUser.mockResolvedValue({
            nik: '880001',
            role: 'Manager',
            roleKey: 'PEJABAT_BRANCH',
            isSuperUser: false,
            warehouseIds: [1],
            isStaff: false,
            permissions: ['stock:view', 'policy:manage'],
        });

        const res = await updateScmtTokenAndSyncAction({
            token: `Bearer ${jwt}`,
            mode: 'incremental',
            runSync: true,
        });

        expect(res.success).toBe(true);
        if (res.success) {
            expect(res.verifiedOwners).toEqual(['TIF', 'TELKOM']);
            expect(res.jobId).toMatch(/^scmt_nte_sync_\d+$/);
        }
        expect(mockSaveEncryptedToken).toHaveBeenCalledTimes(1);
        const savedArg = mockSaveEncryptedToken.mock.calls[0]?.[0] as { encryptedToken: string };
        expect(decryptScmtToken(savedArg.encryptedToken)).toBe(jwt);
        expect(mockDispatchWorkerJob).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'sync:scmt-nte',
                mode: 'incremental',
                triggeredBy: '880001',
            })
        );
    });

    it('blocks STAFF_GUDANG from updating tokens, triggering sync, or polling jobs', async () => {
        mockGetSessionUser.mockResolvedValue({
            nik: '770001',
            role: 'Staff',
            roleKey: 'STAFF_GUDANG',
            isSuperUser: false,
            warehouseIds: [1],
            isStaff: true,
            permissions: ['stock:view', 'reference:sync'],
        });

        await expect(
            updateScmtTokenAndSyncAction({ token: makeFakeJwt({ id: 1 }) })
        ).rejects.toThrow(AuthorizationError);
        await expect(triggerScmtSyncAction({ mode: 'incremental' })).rejects.toThrow(
            AuthorizationError
        );
        await expect(checkScmtSyncJobStatusAction('scmt_nte_sync_123')).rejects.toThrow(
            AuthorizationError
        );
    });

    it('exposes Disconnected auth state only to SuperUser while keeping last sync visible for all users', async () => {
        const overview = createEmptyOverview('tif', 'warehouse');
        overview.syncSummary.totalEnabled = 11;
        overview.syncSummary.okCount = 0;
        overview.syncSummary.lastSyncedAt = '2026-12-22T16:17:46.000Z';
        overview.syncSummary.checkpoints = [
            {
                addressName: 'tif_so_bambe_wh',
                uiLabel: 'Gudang Bambe TIF',
                soName: 'Bambe',
                owner: 'tif',
                scmtLocationId: '95987498',
                totalSn: 80,
                insertedSn: 0,
                updatedSn: 0,
                newLogHeaders: 0,
                newLogItems: 0,
                status: 'AUTH_EXPIRED',
                errorMessage: 'HTTP_401 token expired',
                lastSyncedAt: '2026-12-22T16:17:46.000Z',
                lastAttemptAt: '2026-12-23T02:00:00.000Z',
            },
        ];

        mockGetOverview.mockResolvedValue(overview);
        mockGetSyncConfigMeta.mockResolvedValue({
            hasEncryptedToken: true,
            authStatus: 'AUTH_EXPIRED',
            lastSyncStatus: 'AUTH_EXPIRED',
            lastSyncMode: 'incremental',
            lastTriggeredBy: 'system',
            lastSyncStartedAt: '2026-12-23T02:00:00.000Z',
            lastSyncFinishedAt: '2026-12-23T02:00:05.000Z',
            lastSuccessAt: '2026-12-22T16:17:46.000Z',
            lastErrorCode: 'HTTP_401',
            lastErrorMessage: 'Token SCMT ditolak atau kedaluwarsa (HTTP_401).',
            tokenUpdatedAt: '2026-12-22T15:00:00.000Z',
            tokenUpdatedBy: '906627',
            tokenIat: '2026-12-22T14:55:00.000Z',
            tokenOwnerLabel: 'Regular Warehouse TIF',
        });
        mockListRecentRuns.mockResolvedValue([
            {
                batchId: 'b-1',
                sourceAction: 'system',
                syncMode: 'incremental',
                triggeredBy: 'system',
                warehouseCount: 11,
                snCount: 899,
                status: 'FAILED',
                insertedSn: 0,
                updatedSn: 0,
                touchedSn: 0,
                newLogItems: 0,
                errorMessage: 'Secret stack detail',
                createdAt: '2026-12-23T02:00:00.000Z',
                processedAt: '2026-12-23T02:00:05.000Z',
            },
        ]);

        // 1. SuperUser sees Disconnected & errors
        mockGetSessionUser.mockResolvedValue({
            nik: '906627',
            role: 'SuperUser',
            isSuperUser: true,
            warehouseIds: [],
            isStaff: false,
            permissions: ['*'],
        });
        const suRes = await getNteStockOverviewAction({ tab: 'tif', scope: 'warehouse' });
        expect(suRes.success).toBe(true);
        if (suRes.success) {
            expect(suRes.data.syncSummary.lastSyncedAt).toBe('2026-12-22T16:17:46.000Z');
            expect(suRes.data.syncSummary.syncControl.isSuperUser).toBe(true);
            expect(suRes.data.syncSummary.syncControl.canManage).toBe(true);
            expect(suRes.data.syncSummary.syncControl.authStatus).toBe('AUTH_EXPIRED');
            expect(suRes.data.syncSummary.syncControl.lastErrorMessage).toContain('HTTP_401');
            expect(suRes.data.syncSummary.checkpoints[0]?.status).toBe('AUTH_EXPIRED');
            expect(suRes.data.syncSummary.checkpoints[0]?.errorMessage).toContain('HTTP_401');
        }

        // 2. Pejabat sees lastSyncedAt + canManage=true, but authStatus & errors redacted
        mockGetSessionUser.mockResolvedValue({
            nik: '880001',
            role: 'Manager',
            roleKey: 'PEJABAT_BRANCH',
            isSuperUser: false,
            warehouseIds: [1],
            isStaff: false,
            permissions: ['stock:view', 'policy:manage'],
        });
        const pejRes = await getNteStockOverviewAction({ tab: 'tif', scope: 'warehouse' });
        expect(pejRes.success).toBe(true);
        if (pejRes.success) {
            expect(pejRes.data.syncSummary.lastSyncedAt).toBe('2026-12-22T16:17:46.000Z');
            expect(pejRes.data.syncSummary.syncControl.isSuperUser).toBe(false);
            expect(pejRes.data.syncSummary.syncControl.canManage).toBe(true);
            expect(pejRes.data.syncSummary.syncControl.authStatus).toBeNull();
            expect(pejRes.data.syncSummary.syncControl.lastErrorMessage).toBeNull();
            expect(pejRes.data.syncSummary.checkpoints[0]?.status).toBe('LAST_SYNC');
            expect(pejRes.data.syncSummary.checkpoints[0]?.errorMessage).toBeNull();
        }

        // 3. Staff sees lastSyncedAt, canManage=false, authStatus=null, no error leaks
        mockGetSessionUser.mockResolvedValue({
            nik: '770001',
            role: 'Staff',
            roleKey: 'STAFF_GUDANG',
            isSuperUser: false,
            warehouseIds: [1],
            isStaff: true,
            permissions: ['stock:view', 'reference:sync'],
        });
        const staffRes = await getNteStockOverviewAction({ tab: 'tif', scope: 'warehouse' });
        expect(staffRes.success).toBe(true);
        if (staffRes.success) {
            expect(staffRes.data.syncSummary.lastSyncedAt).toBe('2026-12-22T16:17:46.000Z');
            expect(staffRes.data.syncSummary.syncControl.canManage).toBe(false);
            expect(staffRes.data.syncSummary.syncControl.isSuperUser).toBe(false);
            expect(staffRes.data.syncSummary.syncControl.authStatus).toBeNull();
            expect(staffRes.data.syncSummary.checkpoints[0]?.errorMessage).toBeNull();
            expect(staffRes.data.syncSummary.syncControl.recentRuns[0]?.errorMessage).toBeNull();
        }
    });
});

describe('SCMT Auto-Sync Schedule, SP ELT Migration, and Client Hygiene Contracts', () => {
    it('registers exact WIB schedules 09, 13, 16, 18, 20, 23 in scraper-worker.ts without Telegram', () => {
        const workerSrc = readFileSync(
            join(process.cwd(), 'src/workers/scraper-worker.ts'),
            'utf8'
        );
        expect(workerSrc).toContain("time: '0 9 * * *'");
        expect(workerSrc).toContain("time: '0 13 * * *'");
        expect(workerSrc).toContain("time: '0 16 * * *'");
        expect(workerSrc).toContain("time: '0 18 * * *'");
        expect(workerSrc).toContain("time: '0 20 * * *'");
        expect(workerSrc).toContain("time: '0 23 * * *'");
        expect(workerSrc).toContain("case 'sync:scmt-nte'");

        const syncSvcSrc = readFileSync(
            join(process.cwd(), 'src/lib/services/scmt-sync/scmt-sync-service.ts'),
            'utf8'
        );
        expect(syncSvcSrc).not.toMatch(
            /sendTelegram|telegramNotifier|notifyAdmin|api\.telegram\.org|\/lib\/telegram/i
        );
    });

    it('defines SP ELT staging table and procedures in migration 086', () => {
        const migSrc = readFileSync(
            join(process.cwd(), 'src/lib/db/migrations/086_nte_scmt_elt_staging_and_sps.sql'),
            'utf8'
        );
        expect(migSrc).toContain('CREATE TABLE IF NOT EXISTS etl.stg_scmt_nte_raw');
        expect(migSrc).toContain('CREATE TABLE IF NOT EXISTS nte_inventory.scmt_sync_config');
        expect(migSrc).toContain(
            'CREATE OR REPLACE PROCEDURE nte_inventory.sp_process_scmt_nte_batch'
        );
        expect(migSrc).toContain(
            'CREATE OR REPLACE PROCEDURE nte_inventory.sp_record_scmt_sync_failure'
        );
    });

    it('keeps new Stock NTE sync components accessible and free of server-only imports', () => {
        const tokenDlg = readFileSync(
            join(
                process.cwd(),
                'src/app/(DashboardLayout)/stock-nte/_components/NteScmtTokenDialog.tsx'
            ),
            'utf8'
        );
        expect(tokenDlg).toContain('DialogDescription');
        expect(tokenDlg).not.toContain('@/lib/crypto/scmt-token');
        expect(tokenDlg).not.toContain('@/lib/policies');
        expect(tokenDlg).not.toContain('@/lib/logger');

        const syncSheet = readFileSync(
            join(
                process.cwd(),
                'src/app/(DashboardLayout)/stock-nte/_components/NteSyncStatusSheet.tsx'
            ),
            'utf8'
        );
        expect(syncSheet).toContain('SheetDescription');
        expect(syncSheet).not.toContain('@/lib/policies');
        expect(syncSheet).not.toContain('@/lib/logger');
    });

    it('enforces quarantine lifecycle in migration 087, repository queries, and Python classifier', () => {
        const mig087 = readFileSync(
            join(process.cwd(), 'src/lib/db/migrations/087_nte_scmt_quarantine_scope.sql'),
            'utf8'
        );
        expect(mig087).toContain('ADD COLUMN IF NOT EXISTS is_in_scope BOOLEAN');
        expect(mig087).toContain("'QUARANTINED'");
        expect(mig087).toContain(
            'CREATE OR REPLACE PROCEDURE nte_inventory.sp_process_scmt_nte_batch'
        );

        const repoSrc = readFileSync(
            join(process.cwd(), 'src/lib/repositories/nte-stock.repository.ts'),
            'utf8'
        );
        const inScopeMatches = repoSrc.match(/sn\.is_in_scope\s*=\s*TRUE/g) ?? [];
        expect(inScopeMatches.length).toBeGreaterThanOrEqual(6);

        const dashSrc = readFileSync(
            join(process.cwd(), 'src/app/(DashboardLayout)/_actions/dashboard-queries.ts'),
            'utf8'
        );
        expect(dashSrc).toContain("where('sn.is_in_scope', '=', true)");

        const pyCheck = execFileSync(
            'python3',
            [
                '-B',
                '-c',
                `
import importlib.util, json
spec = importlib.util.spec_from_file_location("sync_scmt_nte", "scripts/sync-scmt-nte.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

codes = {
    "TIFDISTRICT30500": "tif_district_lamongan_wh",
    "TIFSO30503": "tif_so_gresik_wh",
    "WH-230601-172250-978388000": "ta_so_ccan_gresik_wh",
}

# 1. Tagged out to Surabaya then distributed by Jagir WH to external tech -> QUARANTINED
r1 = mod.resolve_scope_and_last_wh(
    "TECHNICIAN", "INTECHNICIAN", None, "16013783", "MIAKA",
    [
        {"location_source_type": "WAREHOUSE", "location_destination_type": "TECHNICIAN", "asal": "TIFSO31405 - TIF SO JAGIR WH", "tujuan": "16013783 - MIAKA"},
        {"location_source_type": "WAREHOUSE", "location_destination_type": "WAREHOUSE", "asal": "TIFDISTRICT30500 - TIF DISTRICT LAMONGAN WH", "tujuan": "TIFDISTRICT31400 - TIF DISTRICT SURABAYA WH"},
    ],
    codes,
)
assert r1 == (False, "QUARANTINED", None, "TIFSO31405", "TIF SO JAGIR WH"), r1

# 2. Installed after external warehouse distribution (after earlier Lamongan leg) -> QUARANTINED
r2 = mod.resolve_scope_and_last_wh(
    "CUSTOMER", "INSTALLED", None, "111", "CUST A",
    [
        {"location_source_type": "TECHNICIAN", "location_destination_type": "CUSTOMER", "asal": "16013783 - MIAKA", "tujuan": "111 - CUST A"},
        {"location_source_type": "WAREHOUSE", "location_destination_type": "TECHNICIAN", "asal": "TIFSO31405 - TIF SO JAGIR WH", "tujuan": "16013783 - MIAKA"},
        {"location_source_type": "WAREHOUSE", "location_destination_type": "WAREHOUSE", "asal": "TIFDISTRICT30500 - TIF DISTRICT LAMONGAN WH", "tujuan": "TIFDISTRICT31400 - TIF DISTRICT SURABAYA WH"},
    ],
    codes,
)
assert r2 == (False, "QUARANTINED", None, "TIFSO31405", "TIF SO JAGIR WH"), r2

# 3. Legacy BULKUPLOAD without warehouse trace -> QUARANTINED
r3 = mod.resolve_scope_and_last_wh(
    "CUSTOMER", "INSTALLED", None, "111", "CUST B",
    [{"location_source_type": None, "location_destination_type": "CUSTOMER", "asal": "-", "tujuan": "111 - CUST B"}],
    codes,
)
assert r3 == (False, "QUARANTINED", None, "111", "CUST B"), r3

# 4. External warehouse item -> QUARANTINED
r4 = mod.resolve_scope_and_last_wh(
    "WAREHOUSE", "AVAILABLE ASSET", None, "WH-230516-162437-394", "TA WITEL CCAN MADURA WH",
    [{"location_source_type": "WAREHOUSE", "location_destination_type": "WAREHOUSE", "asal": "WH-X - OTHER", "tujuan": "WH-230516-162437-394 - TA WITEL CCAN MADURA WH"}],
    codes,
)
assert r4 == (False, "QUARANTINED", None, "WH-230516-162437-394", "TA WITEL CCAN MADURA WH"), r4

# 5. Technician ONPROCESS installation from 11 WH -> IN_TECHNICIAN (IN_SCOPE)
r5 = mod.resolve_scope_and_last_wh(
    "TECHNICIAN", "ONPROCESS", None, "25960073", "ANDIKA",
    [
        {"location_source_type": "TECHNICIAN", "location_destination_type": "CUSTOMER", "asal": "25960073 - ANDIKA", "tujuan": "123 - CUST C"},
        {"location_source_type": "WAREHOUSE", "location_destination_type": "TECHNICIAN", "asal": "TIFSO30503 - TIF SO GRESIK WH", "tujuan": "25960073 - ANDIKA"},
    ],
    codes,
)
assert r5 == (True, "IN_TECHNICIAN", "tif_so_gresik_wh", None, None), r5

# 6. Returned back into 11 WH -> IN_WAREHOUSE (re-entry wakes up quarantine)
r6 = mod.resolve_scope_and_last_wh(
    "WAREHOUSE", "AVAILABLE", "tif_so_gresik_wh", "TIFSO30503", "TIF SO GRESIK WH",
    [], codes,
)
assert r6 == (True, "IN_WAREHOUSE", "tif_so_gresik_wh", None, None), r6
print("PY_QUARANTINE_OK")
`,
            ],
            { cwd: process.cwd(), encoding: 'utf8' }
        );
        expect(pyCheck.trim()).toBe('PY_QUARANTINE_OK');
    });

    it('sends User-Agent and Origin/Referer headers in Python sync script and live probe', async () => {
        const pyHeaderCheck = execFileSync(
            'python3',
            [
                '-B',
                '-c',
                `
import importlib.util
spec = importlib.util.spec_from_file_location("sync_scmt_nte", "scripts/sync-scmt-nte.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

h1 = mod.build_scmt_headers("jwt-test")
assert h1["Authorization"] == "Bearer jwt-test", h1
assert h1["User-Agent"].startswith("Mozilla/"), h1
assert h1["Origin"] == "https://newscmt-nte.telkom.co.id", h1
assert h1["Referer"] == "https://newscmt-nte.telkom.co.id/", h1
assert h1["Connection"] == "keep-alive", h1

h2 = mod.build_scmt_headers("jwt-test", use_keep_alive=False)
assert h2["Connection"] == "close", h2
print("PY_HEADERS_OK")
`,
            ],
            { cwd: process.cwd(), encoding: 'utf8' }
        );
        expect(pyHeaderCheck.trim()).toBe('PY_HEADERS_OK');

        const fetchSpy = vi.fn().mockImplementation(
            async () =>
                new Response(JSON.stringify({ body: [] }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                })
        );
        globalThis.fetch = fetchSpy as unknown as typeof fetch;

        const jwt = makeFakeJwt({ id: 334196, warehouse_id: 95987176 });
        const probe = await verifyScmtTokenLive(jwt);
        expect(probe.ok).toBe(true);
        const init = fetchSpy.mock.calls[0]?.[1] as
            | { headers?: Record<string, string> }
            | undefined;
        expect(init?.headers?.['User-Agent']).toMatch(/^Mozilla\//);
        expect(init?.headers?.Origin).toBe('https://newscmt-nte.telkom.co.id');
        expect(init?.headers?.Referer).toBe('https://newscmt-nte.telkom.co.id/');
    });

    it('auto-upgrades a 1-hour login JWT to SCMT response session token without exp during live probe & rotation', async () => {
        const loginJwt = makeFakeJwt({
            id: 334196,
            warehouse_id: 88720812,
            warehouse_owner_value: 'Regular Warehouse',
            iat: 1798552689,
            exp: 1798556289,
        });
        const upgradedSessionJwt = makeFakeJwt({
            id: 334196,
            warehouse_id: 88720812,
            warehouse_owner_value: 'Regular Warehouse',
            iat: 1798553267,
        });

        globalThis.fetch = vi.fn().mockImplementation(
            async () =>
                new Response(
                    JSON.stringify({
                        body: [{ serial_number: 'SN1' }],
                        token: upgradedSessionJwt,
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } }
                )
        ) as unknown as typeof fetch;

        mockGetSessionUser.mockResolvedValue({
            nik: '906627',
            role: 'SuperUser',
            isSuperUser: true,
            warehouseIds: [],
            isStaff: false,
            permissions: ['*'],
        });

        const res = await updateScmtTokenAndSyncAction({
            token: loginJwt,
            mode: 'incremental',
            runSync: false,
        });

        expect(res.success).toBe(true);
        if (res.success) {
            expect(res.tokenUpgraded).toBe(true);
            expect(res.tokenExp).toBeNull();
        }
        expect(mockSaveEncryptedToken).toHaveBeenCalledTimes(1);
        const saved = mockSaveEncryptedToken.mock.calls[0]?.[0] as {
            encryptedToken: string;
            tokenMeta: { exp: string | null };
        };
        expect(decryptScmtToken(saved.encryptedToken)).toBe(upgradedSessionJwt);
        expect(saved.tokenMeta.exp).toBeNull();

        // Post-sync / pre-sync sliding rotation upgrades an existing finite-exp token in DB too
        const nextSlideJwt = makeFakeJwt({
            id: 334196,
            warehouse_id: 88720812,
            iat: 1798555000,
        });
        globalThis.fetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({ body: [], token: nextSlideJwt }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            })
        ) as unknown as typeof fetch;

        const rotated = await rotateActiveScmtTokenFromApi(loginJwt, 'post_sync_slide');
        expect(rotated).toBe(nextSlideJwt);
        expect(mockRotateEncryptedToken).toHaveBeenCalledTimes(1);
        const rotatedArg = mockRotateEncryptedToken.mock.calls[0]?.[0] as {
            encryptedToken: string;
            tokenMeta: { exp: string | null; lastRotationReason: string };
        };
        expect(decryptScmtToken(rotatedArg.encryptedToken)).toBe(nextSlideJwt);
        expect(rotatedArg.tokenMeta.exp).toBeNull();
        expect(rotatedArg.tokenMeta.lastRotationReason).toBe('post_sync_slide');
    });
});
