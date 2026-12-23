'use server';

import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-server';
import { encryptScmtToken, normalizeScmtBearerToken } from '@/lib/crypto/scmt-token';
import { AuthorizationError } from '@/lib/errors';
import { actionLogger } from '@/lib/logger';
import type { ScmtSyncJobStatus } from '@/lib/nte-stock.types';
import { canManageScmtSync } from '@/lib/policies';
import { redis } from '@/lib/redis';
import { withLock } from '@/lib/redis-lock';
import { scmtSyncRepository } from '@/lib/repositories/scmt-sync.repository';
import {
    executeScmtNteSync,
    SCMT_NTE_SYNC_LOCK_KEY,
    SCMT_NTE_SYNC_LOCK_TTL_SECONDS,
    verifyScmtTokenLive,
} from '@/lib/services/scmt-sync/scmt-sync-service';
import { dispatchWorkerJob, isWorkerActive } from '@/lib/workers/worker-client';

const syncModeSchema = z.enum(['incremental', 'full_enrich']).default('incremental');

const updateTokenSchema = z.object({
    token: z
        .string()
        .trim()
        .min(20, 'Tokenx SCMT terlalu pendek.')
        .max(4096, 'Tokenx SCMT melebihi batas panjang.'),
    mode: syncModeSchema,
    runSync: z.boolean().default(true),
});

const triggerSyncSchema = z.object({
    mode: syncModeSchema,
});

const jobIdSchema = z
    .string()
    .trim()
    .regex(/^scmt_nte_sync_\d+$/, 'Format Job ID sinkronisasi tidak valid.');

async function requireScmtSyncManager() {
    const user = await getSessionUser();
    if (!canManageScmtSync(user)) {
        throw new AuthorizationError(
            'Akses ditolak: hanya SuperUser atau Pejabat berwenang yang dapat mengelola Token & Sync SCMT.'
        );
    }
    return user;
}

async function queueOrExecuteScmtSyncJob(options: {
    mode: 'incremental' | 'full_enrich';
    triggeredBy: string;
}): Promise<{ ok: true; jobId: string } | { ok: false; error: string }> {
    const activeLock = await redis.get(SCMT_NTE_SYNC_LOCK_KEY).catch(() => null);
    if (activeLock) {
        return {
            ok: false,
            error: 'Sinkronisasi SCMT sedang berjalan di latar belakang. Tunggu hingga selesai.',
        };
    }

    const jobId = `scmt_nte_sync_${Date.now()}`;
    const workerActive = await isWorkerActive();

    if (workerActive) {
        await redis.set(
            `job:${jobId}`,
            JSON.stringify({
                status: 'queued',
                message: 'Job sinkronisasi SCMT masuk ke antrean mtms-worker...',
            } satisfies ScmtSyncJobStatus),
            'EX',
            3600
        );

        const dispatched = await dispatchWorkerJob({
            id: jobId,
            type: 'sync:scmt-nte',
            mode: options.mode,
            triggeredBy: options.triggeredBy,
            createdAt: Date.now(),
        });

        if (!dispatched) {
            await redis.del(`job:${jobId}`).catch(() => {});
            return { ok: false, error: 'Gagal mengirim job sinkronisasi ke background worker.' };
        }
        return { ok: true, jobId };
    }

    // Fallback in-process saat mtms-worker belum berjalan (mis. mode development lokal)
    await redis.set(
        `job:${jobId}`,
        JSON.stringify({
            status: 'running',
            message: 'Menjalankan sinkronisasi SCMT...',
        } satisfies ScmtSyncJobStatus),
        'EX',
        3600
    );

    void Promise.resolve().then(async () => {
        try {
            const locked = await withLock(
                SCMT_NTE_SYNC_LOCK_KEY,
                SCMT_NTE_SYNC_LOCK_TTL_SECONDS,
                async () =>
                    executeScmtNteSync({
                        mode: options.mode,
                        action: 'manual',
                        triggeredBy: options.triggeredBy,
                        onProgress: async (message) => {
                            await redis.set(
                                `job:${jobId}`,
                                JSON.stringify({
                                    status: 'running',
                                    message,
                                } satisfies ScmtSyncJobStatus),
                                'EX',
                                3600
                            );
                        },
                    })
            );

            if (!locked.acquired) {
                await redis.set(
                    `job:${jobId}`,
                    JSON.stringify({
                        status: 'error',
                        error: 'Sinkronisasi SCMT sedang berjalan oleh proses lain.',
                    } satisfies ScmtSyncJobStatus),
                    'EX',
                    3600
                );
                return;
            }

            const result = locked.result;
            if (result.ok) {
                await redis.set(
                    `job:${jobId}`,
                    JSON.stringify({
                        status: 'success',
                        message: `Sync selesai (${result.warehouses} gudang): +${result.insertedSn} SN baru, ${result.updatedSn} diperbarui, ${result.touchedSn} tetap, +${result.newLogItems} log baru.`,
                        data: {
                            mode: result.mode,
                            insertedSn: result.insertedSn,
                            updatedSn: result.updatedSn,
                            touchedSn: result.touchedSn,
                            newLogItems: result.newLogItems,
                            warehouses: result.warehouses,
                        },
                    } satisfies ScmtSyncJobStatus),
                    'EX',
                    3600
                );
            } else {
                await redis.set(
                    `job:${jobId}`,
                    JSON.stringify({
                        status: 'error',
                        authExpired: result.authExpired,
                        error: result.errorMessage || 'Sinkronisasi SCMT gagal.',
                    } satisfies ScmtSyncJobStatus),
                    'EX',
                    3600
                );
            }
        } catch (err) {
            actionLogger.error(
                '[SCMT-SYNC] Background fallback sync failed',
                err instanceof Error ? err : new Error(String(err))
            );
            await redis.set(
                `job:${jobId}`,
                JSON.stringify({
                    status: 'error',
                    error: err instanceof Error ? err.message : 'Sinkronisasi gagal',
                } satisfies ScmtSyncJobStatus),
                'EX',
                3600
            );
        }
    });

    return { ok: true, jobId };
}

/**
 * Memverifikasi Tokenx SCMT secara live (1 endpoint TIF + 1 endpoint CCAN),
 * mengenkripsi (AES-256-GCM) ke DB, lalu otomatis mengantrekan job sync jika diminta.
 */
export async function updateScmtTokenAndSyncAction(input: unknown): Promise<
    | {
          success: true;
          jobId: string | null;
          syncWarning?: string;
          verifiedOwners: string[];
          tokenOwnerLabel: string | null;
      }
    | { success: false; error: string; authRejected?: boolean }
> {
    const user = await requireScmtSyncManager();

    const parsed = updateTokenSchema.safeParse(input);
    if (!parsed.success) {
        return {
            success: false,
            error: parsed.error.issues[0]?.message ?? 'Input Tokenx tidak valid.',
        };
    }

    const probe = await verifyScmtTokenLive(parsed.data.token);
    if (!probe.ok) {
        return {
            success: false,
            authRejected: probe.authRejected,
            error: probe.error,
        };
    }

    try {
        const normalized = normalizeScmtBearerToken(parsed.data.token);
        const encryptedToken = encryptScmtToken(normalized);
        await scmtSyncRepository.saveEncryptedToken({
            encryptedToken,
            updatedBy: user.nik,
            tokenIat: probe.metadata.iat,
            tokenMeta: {
                userId: probe.metadata.userId,
                roleId: probe.metadata.roleId,
                buRoleId: probe.metadata.buRoleId,
                warehouseId: probe.metadata.warehouseId,
                warehouseOwnerId: probe.metadata.warehouseOwnerId,
                warehouseOwnerValue: probe.metadata.warehouseOwnerValue,
                schemeLogin: probe.metadata.schemeLogin,
            },
        });

        let jobId: string | null = null;
        let syncWarning: string | undefined;
        if (parsed.data.runSync) {
            const queued = await queueOrExecuteScmtSyncJob({
                mode: parsed.data.mode,
                triggeredBy: user.nik,
            });
            if (queued.ok) {
                jobId = queued.jobId;
            } else {
                syncWarning = queued.error;
            }
        }

        actionLogger.info(
            `[SCMT-TOKEN] Tokenx SCMT diperbarui oleh NIK ${user.nik} (owner: ${probe.metadata.warehouseOwnerValue ?? 'unknown'})`
        );

        return {
            success: true,
            jobId,
            syncWarning,
            verifiedOwners: probe.probedEndpoints.map((ep) => ep.owner.toUpperCase()),
            tokenOwnerLabel: probe.metadata.warehouseOwnerValue,
        };
    } catch (error) {
        actionLogger.error(
            'updateScmtTokenAndSyncAction failed',
            error instanceof Error ? error : new Error(String(error))
        );
        return {
            success: false,
            error: 'Gagal menyimpan Tokenx terenkripsi ke database.',
        };
    }
}

/**
 * Memicu sinkronisasi manual SCMT NTE menggunakan Tokenx aktif yang tersimpan.
 */
export async function triggerScmtSyncAction(
    input: unknown = {}
): Promise<{ success: true; jobId: string } | { success: false; error: string }> {
    const user = await requireScmtSyncManager();

    const parsed = triggerSyncSchema.safeParse(input);
    if (!parsed.success) {
        return { success: false, error: 'Parameter mode sinkronisasi tidak valid.' };
    }

    const stored = await scmtSyncRepository.getEncryptedToken().catch(() => null);
    const hasEnvToken = Boolean(process.env.SCMT_BEARER_TOKEN?.trim());
    if (!stored?.encryptedToken && !hasEnvToken) {
        return {
            success: false,
            error: 'Tokenx SCMT belum tersedia. Gunakan "Perbarui Token & Sync SCMT" terlebih dahulu.',
        };
    }

    const queued = await queueOrExecuteScmtSyncJob({
        mode: parsed.data.mode,
        triggeredBy: user.nik,
    });
    if (!queued.ok) {
        return { success: false, error: queued.error };
    }

    actionLogger.info(
        `[SCMT-SYNC] Sinkronisasi manual (${parsed.data.mode}) dipicu oleh NIK ${user.nik}, job=${queued.jobId}`
    );
    return { success: true, jobId: queued.jobId };
}

/**
 * Mengecek progres job sinkronisasi SCMT NTE yang sedang berjalan di Redis.
 */
export async function checkScmtSyncJobStatusAction(
    jobIdInput: unknown
): Promise<ScmtSyncJobStatus> {
    await requireScmtSyncManager();

    const parsed = jobIdSchema.safeParse(jobIdInput);
    if (!parsed.success) {
        return { status: 'error', error: 'Job ID tidak valid.' };
    }

    try {
        const raw = await redis.get(`job:${parsed.data}`);
        if (!raw) return { status: 'not_found' };
        return JSON.parse(raw) as ScmtSyncJobStatus;
    } catch (error) {
        actionLogger.warn('[SCMT-SYNC] Gagal membaca status job dari Redis', {
            error: error instanceof Error ? error.message : String(error),
        });
        return { status: 'error', error: 'Gagal memeriksa status job.' };
    }
}
