'use server';

import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-server';
import { db } from '@/lib/db/db';
import { actionLogger } from '@/lib/logger';
import type {
    NteModelSummaryRow,
    NteSerialDetail,
    NteSerialRow,
    NteStockOverviewData,
    PaginatedResult,
} from '@/lib/nte-stock.types';
import {
    type NteScopeBucket,
    type NteTabKey,
    resolveNteWarehouseAccess,
} from '@/lib/nte-stock-scope';
import { canManageScmtSync } from '@/lib/policies';
import { createNteRepository } from '@/lib/repositories/nte.repository';
import {
    createEmptyOverview,
    createNteStockRepository,
} from '@/lib/repositories/nte-stock.repository';
import { scmtSyncRepository } from '@/lib/repositories/scmt-sync.repository';

const pageSchema = z.number().int().min(1).max(100_000);
const LEGACY_PAGE_SIZE = 50;

const tabSchema = z.enum(['tif', 'telkom']).default('tif');
const scopeSchema = z.enum(['warehouse', 'technician', 'installed', 'all']).default('warehouse');

const overviewInputSchema = z.object({
    tab: tabSchema,
    scope: scopeSchema,
});

const listFilterSchema = z.object({
    tab: tabSchema,
    scope: scopeSchema,
    warehouse: z.string().trim().max(80).optional(),
    statusGroup: z.string().trim().max(30).optional(),
    statusCode: z.string().trim().max(40).optional(),
    itemType: z.string().trim().max(40).optional(),
    merek: z.string().trim().max(50).optional(),
    owner: z.string().trim().max(40).optional(),
    search: z.string().trim().max(120).optional(),
    page: z.number().int().min(1).max(100_000).default(1),
    pageSize: z.number().int().min(5).max(100).default(20),
});

const serialNumberSchema = z.string().trim().min(1).max(100);

function assertAuthenticatedUser(user: {
    role: string | null;
    isSuperUser?: boolean;
    roleKey?: string | null;
}) {
    if (!user.role && !user.isSuperUser && !user.roleKey) {
        throw new Error('Unauthorized');
    }
}

export async function getNteStock(pageInput: unknown) {
    const user = await getSessionUser();
    assertAuthenticatedUser(user);

    const parsedPage = pageSchema.safeParse(pageInput);
    if (!parsedPage.success) {
        return {
            success: false as const,
            error: 'Halaman tidak valid.',
            rows: [],
            page: 1,
            total: 0,
        };
    }

    const page = parsedPage.data;
    const access = resolveNteWarehouseAccess(user);
    if (access.kind === 'none') {
        return { success: true as const, rows: [], page, total: 0 };
    }

    const warehouseIds: number[] | null =
        access.kind === 'scoped' && access.isStaff ? access.warehouseIds : null;

    try {
        const result = await createNteRepository(db).getStockSummary({
            warehouseIds,
            limit: LEGACY_PAGE_SIZE,
            offset: (page - 1) * LEGACY_PAGE_SIZE,
        });
        const rows = result.rows;
        return {
            success: true as const,
            rows: rows.map((row) => ({ ...row, jumlah: Number(row.jumlah) })),
            page,
            total: Number(rows[0]?.total_count ?? 0),
        };
    } catch (error) {
        actionLogger.error(
            'getNteStock failed',
            error instanceof Error ? error : new Error(String(error))
        );
        return {
            success: false as const,
            error: 'Gagal memuat stok NTE.',
            rows: [],
            page,
            total: 0,
        };
    }
}

export async function getNteStockOverviewAction(input: {
    tab?: NteTabKey;
    scope?: NteScopeBucket;
}): Promise<
    | { success: true; data: NteStockOverviewData; hasAccess: boolean }
    | { success: false; error: string }
> {
    const user = await getSessionUser();
    assertAuthenticatedUser(user);

    const parsed = overviewInputSchema.safeParse(input);
    if (!parsed.success) {
        return { success: false, error: 'Parameter overview stok NTE tidak valid.' };
    }

    const access = resolveNteWarehouseAccess(user);
    if (access.kind === 'none') {
        return {
            success: true,
            hasAccess: false,
            data: createEmptyOverview(parsed.data.tab, parsed.data.scope),
        };
    }

    try {
        const canManage = canManageScmtSync(user);
        const isSuperUser = Boolean(user.isSuperUser);

        const [rawData, configMeta, recentRunsRaw] = await Promise.all([
            createNteStockRepository(db).getOverview({
                tab: parsed.data.tab,
                scope: parsed.data.scope,
                access,
            }),
            scmtSyncRepository.getSyncConfigMeta().catch(() => null),
            scmtSyncRepository.listRecentRuns(10).catch(() => []),
        ]);

        const hasToken =
            Boolean(configMeta?.hasEncryptedToken) ||
            Boolean(process.env.SCMT_BEARER_TOKEN?.trim());
        const resolvedAuthStatus = isSuperUser
            ? hasToken
                ? (configMeta?.authStatus ?? 'ACTIVE')
                : 'UNCONFIGURED'
            : null;

        const sanitizedCheckpoints = rawData.syncSummary.checkpoints.map((cp) => ({
            ...cp,
            status: !isSuperUser && cp.status === 'AUTH_EXPIRED' ? 'LAST_SYNC' : cp.status,
            errorMessage: isSuperUser ? cp.errorMessage : null,
        }));

        const sanitizedRuns = recentRunsRaw.map((run) => ({
            ...run,
            errorMessage: isSuperUser ? run.errorMessage : null,
        }));

        const data: NteStockOverviewData = {
            ...rawData,
            syncSummary: {
                ...rawData.syncSummary,
                lastSyncedAt: rawData.syncSummary.lastSyncedAt ?? configMeta?.lastSuccessAt ?? null,
                checkpoints: sanitizedCheckpoints,
                syncControl: {
                    canManage,
                    isSuperUser,
                    authStatus: resolvedAuthStatus,
                    lastSyncStatus: isSuperUser ? (configMeta?.lastSyncStatus ?? null) : null,
                    lastSyncMode: configMeta?.lastSyncMode ?? null,
                    lastSyncedAt:
                        rawData.syncSummary.lastSyncedAt ?? configMeta?.lastSuccessAt ?? null,
                    lastAttemptAt: configMeta?.lastSyncFinishedAt ?? null,
                    lastErrorCode: isSuperUser ? (configMeta?.lastErrorCode ?? null) : null,
                    lastErrorMessage: isSuperUser ? (configMeta?.lastErrorMessage ?? null) : null,
                    tokenUpdatedAt: canManage ? (configMeta?.tokenUpdatedAt ?? null) : null,
                    tokenUpdatedBy: canManage ? (configMeta?.tokenUpdatedBy ?? null) : null,
                    tokenIat: canManage ? (configMeta?.tokenIat ?? null) : null,
                    tokenExp: canManage ? (configMeta?.tokenExp ?? null) : null,
                    tokenOwnerLabel: canManage ? (configMeta?.tokenOwnerLabel ?? null) : null,
                    recentRuns: sanitizedRuns,
                },
            },
        };

        return { success: true, hasAccess: true, data };
    } catch (error) {
        actionLogger.error(
            'getNteStockOverviewAction failed',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, error: 'Gagal memuat ringkasan stok NTE.' };
    }
}

export async function getNteStockModelsAction(
    input: unknown
): Promise<
    { success: true; data: PaginatedResult<NteModelSummaryRow> } | { success: false; error: string }
> {
    const user = await getSessionUser();
    assertAuthenticatedUser(user);

    const parsed = listFilterSchema.safeParse(input);
    if (!parsed.success) {
        return { success: false, error: 'Filter ringkasan model NTE tidak valid.' };
    }

    const access = resolveNteWarehouseAccess(user);
    try {
        const data = await createNteStockRepository(db).listModels(parsed.data, access);
        return { success: true, data };
    } catch (error) {
        actionLogger.error(
            'getNteStockModelsAction failed',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, error: 'Gagal memuat ringkasan model NTE.' };
    }
}

export async function getNteStockSerialsAction(
    input: unknown
): Promise<
    { success: true; data: PaginatedResult<NteSerialRow> } | { success: false; error: string }
> {
    const user = await getSessionUser();
    assertAuthenticatedUser(user);

    const parsed = listFilterSchema.safeParse(input);
    if (!parsed.success) {
        return { success: false, error: 'Filter daftar SN NTE tidak valid.' };
    }

    const access = resolveNteWarehouseAccess(user);
    try {
        const data = await createNteStockRepository(db).listSerials(parsed.data, access);
        return { success: true, data };
    } catch (error) {
        actionLogger.error(
            'getNteStockSerialsAction failed',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, error: 'Gagal memuat daftar serial number NTE.' };
    }
}

export async function getNteSerialDetailAction(
    serialNumberInput: unknown
): Promise<{ success: true; data: NteSerialDetail | null } | { success: false; error: string }> {
    const user = await getSessionUser();
    assertAuthenticatedUser(user);

    const parsed = serialNumberSchema.safeParse(serialNumberInput);
    if (!parsed.success) {
        return { success: false, error: 'Serial number tidak valid.' };
    }

    const access = resolveNteWarehouseAccess(user);
    try {
        const data = await createNteStockRepository(db).getSerialDetail(parsed.data, access);
        return { success: true, data };
    } catch (error) {
        actionLogger.error(
            'getNteSerialDetailAction failed',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, error: 'Gagal memuat detail serial number.' };
    }
}
