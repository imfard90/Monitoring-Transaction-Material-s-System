import type { Pool } from 'pg';
import * as dbModule from '@/lib/db/db';
import type {
    NteScmtAuthStatus,
    NteScmtRunHistoryItem,
    NteScmtSyncRunStatus,
} from '@/lib/nte-stock.types';
import type { NteTabKey } from '@/lib/nte-stock-presentation';

export interface ScmtSyncConfigRecord {
    hasEncryptedToken: boolean;
    authStatus: NteScmtAuthStatus;
    lastSyncStatus: NteScmtSyncRunStatus;
    lastSyncMode: string | null;
    lastTriggeredBy: string | null;
    lastSyncStartedAt: string | null;
    lastSyncFinishedAt: string | null;
    lastSuccessAt: string | null;
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    tokenUpdatedAt: string | null;
    tokenUpdatedBy: string | null;
    tokenIat: string | null;
    tokenExp?: string | null;
    tokenOwnerLabel: string | null;
}

export interface ScmtProbeEndpoint {
    addressName: string;
    owner: NteTabKey;
    scmtLocationId: number;
}

function toIso(value: Date | string | null | undefined): string | null {
    if (!value) return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

export function createScmtSyncRepository(customPool?: Pool) {
    const getPool = (): Pool => customPool ?? dbModule.pool;

    return {
        /**
         * Mengambil metadata konfigurasi sync & token (TANPA mengekspos ciphertext token).
         */
        async getSyncConfigMeta(): Promise<ScmtSyncConfigRecord | null> {
            const pool = getPool();
            const res = await pool.query<{
                has_encrypted_token: boolean;
                auth_status: NteScmtAuthStatus;
                last_sync_status: NteScmtSyncRunStatus;
                last_sync_mode: string | null;
                last_triggered_by: string | null;
                last_sync_started_at: Date | null;
                last_sync_finished_at: Date | null;
                last_success_at: Date | null;
                last_error_code: string | null;
                last_error_message: string | null;
                token_updated_at: Date | null;
                token_updated_by: string | null;
                token_iat: Date | null;
                token_meta: Record<string, unknown> | null;
            }>(`
                SELECT
                    (encrypted_token IS NOT NULL AND btrim(encrypted_token) <> '') AS has_encrypted_token,
                    auth_status,
                    last_sync_status,
                    last_sync_mode,
                    last_triggered_by,
                    last_sync_started_at,
                    last_sync_finished_at,
                    last_success_at,
                    last_error_code,
                    last_error_message,
                    token_updated_at,
                    token_updated_by,
                    token_iat,
                    token_meta
                FROM nte_inventory.scmt_sync_config
                WHERE id = 1
                LIMIT 1;
            `);

            const row = res.rows[0];
            if (!row) return null;

            const ownerVal =
                row.token_meta && typeof row.token_meta.warehouseOwnerValue === 'string'
                    ? row.token_meta.warehouseOwnerValue
                    : null;
            const tokenExp =
                row.token_meta && typeof row.token_meta.exp === 'string'
                    ? row.token_meta.exp
                    : null;

            return {
                hasEncryptedToken: Boolean(row.has_encrypted_token),
                authStatus: row.auth_status,
                lastSyncStatus: row.last_sync_status,
                lastSyncMode: row.last_sync_mode,
                lastTriggeredBy: row.last_triggered_by,
                lastSyncStartedAt: toIso(row.last_sync_started_at),
                lastSyncFinishedAt: toIso(row.last_sync_finished_at),
                lastSuccessAt: toIso(row.last_success_at),
                lastErrorCode: row.last_error_code,
                lastErrorMessage: row.last_error_message,
                tokenUpdatedAt: toIso(row.token_updated_at),
                tokenUpdatedBy: row.token_updated_by,
                tokenIat: toIso(row.token_iat),
                tokenExp,
                tokenOwnerLabel: ownerVal,
            };
        },

        /**
         * Hanya dipakai server/worker untuk mengambil ciphertext Tokenx SCMT.
         */
        async getEncryptedToken(): Promise<{
            encryptedToken: string | null;
            authStatus: NteScmtAuthStatus;
        }> {
            const pool = getPool();
            const res = await pool.query<{
                encrypted_token: string | null;
                auth_status: NteScmtAuthStatus;
            }>(`
                SELECT encrypted_token, auth_status
                FROM nte_inventory.scmt_sync_config
                WHERE id = 1
                LIMIT 1;
            `);
            const row = res.rows[0];
            return {
                encryptedToken: row?.encrypted_token ?? null,
                authStatus: row?.auth_status ?? 'UNCONFIGURED',
            };
        },

        /**
         * Menyimpan Tokenx SCMT terenkripsi (AES-256-GCM) dan mengaktifkan kembali status auth.
         */
        async saveEncryptedToken(params: {
            encryptedToken: string;
            updatedBy: string;
            tokenIat: string | null;
            tokenMeta: Record<string, unknown>;
        }): Promise<void> {
            const pool = getPool();
            await pool.query(
                `
                INSERT INTO nte_inventory.scmt_sync_config (
                    id,
                    encrypted_token,
                    token_updated_at,
                    token_updated_by,
                    token_iat,
                    token_meta,
                    auth_status,
                    last_error_code,
                    last_error_message,
                    updated_at
                )
                VALUES (1, $1, NOW(), $2, $3::timestamptz, $4::jsonb, 'ACTIVE', NULL, NULL, NOW())
                ON CONFLICT (id) DO UPDATE SET
                    encrypted_token   = EXCLUDED.encrypted_token,
                    token_updated_at  = NOW(),
                    token_updated_by  = EXCLUDED.token_updated_by,
                    token_iat         = EXCLUDED.token_iat,
                    token_meta        = EXCLUDED.token_meta,
                    auth_status       = 'ACTIVE',
                    last_sync_status  = CASE
                        WHEN nte_inventory.scmt_sync_config.last_sync_status = 'AUTH_EXPIRED'
                            THEN 'IDLE'
                        ELSE nte_inventory.scmt_sync_config.last_sync_status
                    END,
                    last_error_code   = NULL,
                    last_error_message = NULL,
                    updated_at        = NOW();
                `,
                [
                    params.encryptedToken,
                    params.updatedBy,
                    params.tokenIat,
                    JSON.stringify(params.tokenMeta),
                ]
            );
        },

        /**
         * Merotasi Tokenx terenkripsi secara otomatis memakai sliding token terbaru dari API SCMT
         * tanpa mengubah histori aktor (`token_updated_by`) maupun status sync yang sedang berjalan.
         */
        async rotateEncryptedToken(params: {
            encryptedToken: string;
            tokenIat: string | null;
            tokenMeta: Record<string, unknown>;
        }): Promise<void> {
            const pool = getPool();
            await pool.query(
                `
                UPDATE nte_inventory.scmt_sync_config
                SET
                    encrypted_token    = $1,
                    token_updated_at   = NOW(),
                    token_iat          = $2::timestamptz,
                    token_meta         = $3::jsonb,
                    auth_status        = 'ACTIVE',
                    last_error_code    = NULL,
                    last_error_message = NULL,
                    updated_at         = NOW()
                WHERE id = 1;
                `,
                [params.encryptedToken, params.tokenIat, JSON.stringify(params.tokenMeta)]
            );
        },

        async markSyncRunning(params: {
            syncMode: 'incremental' | 'full_enrich';
            triggeredBy: string;
        }): Promise<void> {
            const pool = getPool();
            await pool.query(
                `
                UPDATE nte_inventory.scmt_sync_config
                SET
                    last_sync_status     = 'RUNNING',
                    last_sync_mode       = $1,
                    last_triggered_by    = $2,
                    last_sync_started_at = NOW(),
                    updated_at           = NOW()
                WHERE id = 1;
                `,
                [params.syncMode, params.triggeredBy]
            );
        },

        async recordSyncFailure(params: {
            syncMode: 'incremental' | 'full_enrich';
            triggeredBy: string;
            errorCode: string;
            errorMessage: string;
        }): Promise<void> {
            const pool = getPool();
            await pool.query('CALL nte_inventory.sp_record_scmt_sync_failure($1, $2, $3, $4);', [
                params.syncMode,
                params.triggeredBy,
                params.errorCode,
                params.errorMessage,
            ]);
        },

        /**
         * Mengambil masing-masing 1 endpoint aktif TIF dan TELKOM (CCAN) untuk uji token.
         */
        async listActiveProbeEndpoints(): Promise<ScmtProbeEndpoint[]> {
            const pool = getPool();
            const res = await pool.query<{
                address_name: string;
                owner: string;
                scmt_location_id: string;
            }>(`
                SELECT DISTINCT ON (addr.owner::text)
                    addr.address_name,
                    addr.owner::text AS owner,
                    addr.scmt_location_id::text AS scmt_location_id
                FROM nte_inventory.mas_address_nte addr
                WHERE addr.sync_enabled = TRUE
                  AND addr.scmt_location_id IS NOT NULL
                ORDER BY addr.owner::text, addr.address_name;
            `);

            return res.rows.map((r) => ({
                addressName: r.address_name,
                owner: r.owner === 'tif' ? 'tif' : 'telkom',
                scmtLocationId: Number(r.scmt_location_id),
            }));
        },

        async listRecentRuns(limit = 10): Promise<NteScmtRunHistoryItem[]> {
            const pool = getPool();
            const res = await pool.query<{
                batch_id: string;
                source_action: 'system' | 'manual';
                sync_mode: 'incremental' | 'full_enrich';
                triggered_by: string;
                warehouse_count: number;
                sn_count: number;
                status: 'PENDING' | 'PROCESSED' | 'FAILED';
                summary_result: Record<string, unknown> | null;
                error_message: string | null;
                created_at: Date;
                processed_at: Date | null;
            }>(
                `
                SELECT
                    batch_id::text AS batch_id,
                    source_action,
                    sync_mode,
                    triggered_by,
                    warehouse_count,
                    sn_count,
                    status,
                    summary_result,
                    error_message,
                    created_at,
                    processed_at
                FROM etl.stg_scmt_nte_raw
                ORDER BY created_at DESC
                LIMIT $1;
                `,
                [Math.max(1, Math.min(limit, 30))]
            );

            const toNumOrNull = (val: unknown): number | null =>
                typeof val === 'number' && Number.isFinite(val) ? val : null;

            return res.rows.map((row) => ({
                batchId: row.batch_id,
                sourceAction: row.source_action,
                syncMode: row.sync_mode,
                triggeredBy: row.triggered_by,
                warehouseCount: Number(row.warehouse_count ?? 0),
                snCount: Number(row.sn_count ?? 0),
                status: row.status,
                insertedSn: toNumOrNull(row.summary_result?.inserted_sn),
                updatedSn: toNumOrNull(row.summary_result?.updated_sn),
                touchedSn: toNumOrNull(row.summary_result?.touched_sn),
                newLogItems: toNumOrNull(row.summary_result?.new_log_items),
                errorMessage: row.error_message,
                createdAt: toIso(row.created_at) ?? new Date().toISOString(),
                processedAt: toIso(row.processed_at),
            }));
        },
    };
}

export const scmtSyncRepository = createScmtSyncRepository();
