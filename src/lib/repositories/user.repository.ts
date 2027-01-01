import { type Kysely, sql } from 'kysely';
import { invalidateNotificationCache } from '@/lib/cache/lru-cache';
import { decryptLensaPassword } from '@/lib/crypto/decrypt-lensa';
import type {
    DB,
    LensaAccount,
    LensaAccountAuthError,
    LensaAuthIssueCode,
} from '@/lib/db/database.types';
import { db } from '@/lib/db/db';
import type { LensaAuthGuardIssue } from '@/lib/lensa-scraper/lensa-auth-guard';
import { actionLogger } from '@/lib/logger';
import { LENSA_DECRYPT_FAILED_MESSAGE } from '@/lib/services/lensa-auth-status';

export interface LensaCredentialIssueRecord {
    userId: string;
    nik: string;
    userName: string;
    lensaUsername: string;
    code: LensaAuthIssueCode;
    message: string;
    occurredAt: string | null;
}

interface LinkedLensaUserRow {
    id: string;
    nik: string;
    name: string;
    lensa_acount: LensaAccount | null;
}

function safeDecryptLensa(
    encrypted: string | undefined
): { ok: true; value: string } | { ok: false } {
    if (!encrypted) return { ok: false };
    try {
        const value = decryptLensaPassword(encrypted);
        return value ? { ok: true, value } : { ok: false };
    } catch {
        return { ok: false };
    }
}

async function inspectRedisGuardIssueSafe(
    username: string,
    password: string
): Promise<LensaAuthGuardIssue | null> {
    try {
        const { inspectLensaAuthGuardIssue } = await import('@/lib/lensa-scraper/lensa-auth-guard');
        return await inspectLensaAuthGuardIssue(username, password);
    } catch (err) {
        actionLogger.warn('[UserRepository] Gagal memeriksa status Redis guard Lensa:', {
            username,
            error: err instanceof Error ? err.message : String(err),
        });
        return null;
    }
}

function isLinkedLensaUserRow(row: {
    id: string;
    nik: string | null;
    name: string;
    lensa_acount: LensaAccount | null;
}): row is LinkedLensaUserRow {
    return typeof row.nik === 'string' && row.nik.length > 0 && row.lensa_acount !== null;
}

const LENSA_ISSUES_LIST_LIMIT = 500;

async function resolveRowLensaIssue(
    row: LinkedLensaUserRow
): Promise<LensaCredentialIssueRecord | null> {
    const account = row.lensa_acount;
    const lensaUsername = account?.username?.trim();
    if (!account || !lensaUsername) return null;

    const storedError = account.auth_error;
    if (storedError?.code && storedError.message) {
        return {
            userId: row.id,
            nik: row.nik,
            userName: row.name,
            lensaUsername,
            code: storedError.code,
            message: storedError.message,
            occurredAt: storedError.occurred_at || account.updated_at || null,
        };
    }

    const decrypted = safeDecryptLensa(account.password);
    if (!decrypted.ok) {
        return {
            userId: row.id,
            nik: row.nik,
            userName: row.name,
            lensaUsername,
            code: 'LENSA_DECRYPT_FAILED',
            message: LENSA_DECRYPT_FAILED_MESSAGE,
            occurredAt: account.updated_at || null,
        };
    }

    const guardIssue = await inspectRedisGuardIssueSafe(lensaUsername, decrypted.value);
    if (!guardIssue) return null;

    return {
        userId: row.id,
        nik: row.nik,
        userName: row.name,
        lensaUsername,
        code: guardIssue.code,
        message: guardIssue.message,
        occurredAt: guardIssue.occurredAt || account.updated_at || null,
    };
}

/**
 * Repository for `auth.user` reads/writes.
 *
 * Server actions must not issue raw `sql` templates against the auth schema
 * (AGENTS.md §1.3). This repository centralises the few queries the app needs
 * against `auth.user` outside Better Auth's own API.
 */
export interface UserRepository {
    getLensaAccountByUserId(userId: string): Promise<LensaAccount | null>;
    setLensaAccountByUserId(userId: string, account: LensaAccount | null): Promise<void>;
    getUserIdByNik(nik: string): Promise<string | null>;
    clearApiKeyByUserId(userId: string): Promise<void>;
    recordLensaAccountAuthError(params: {
        username?: string | null;
        password?: string | null;
        nik?: string | null;
        code: LensaAuthIssueCode;
        message: string;
    }): Promise<void>;
    clearLensaAccountAuthError(params: { username: string; password?: string }): Promise<void>;
    getOwnLensaCredentialIssue(nik: string): Promise<LensaCredentialIssueRecord | null>;
    listLensaCredentialIssues(): Promise<LensaCredentialIssueRecord[]>;
}

export function createUserRepository(db: Kysely<DB>): UserRepository {
    return {
        async getLensaAccountByUserId(userId) {
            const row = await db
                .selectFrom('auth.user')
                .select(sql<LensaAccount | null>`lensa_acount`.as('lensa_acount'))
                .where('id', '=', userId)
                .executeTakeFirst();
            return row?.lensa_acount ?? null;
        },

        async setLensaAccountByUserId(userId, account) {
            await db
                .updateTable('auth.user')
                .set({
                    lensa_acount: account
                        ? sql<LensaAccount>`CAST(${JSON.stringify(account)} AS JSONB)`
                        : null,
                })
                .where('id', '=', userId)
                .execute();
        },

        async getUserIdByNik(nik) {
            const row = await db
                .selectFrom('auth.user')
                .select('id')
                .where('nik', '=', nik)
                .executeTakeFirst();
            return row?.id ?? null;
        },

        async clearApiKeyByUserId(userId) {
            await db
                .updateTable('auth.user')
                .set({ api_key: null, appr_api: false })
                .where('id', '=', userId)
                .execute();
        },

        async recordLensaAccountAuthError(params) {
            const cleanNik = params.nik?.trim() || '';
            const cleanUser = params.username?.trim() || '';
            if (!cleanNik && !cleanUser) return;

            let rowsQuery = db
                .selectFrom('auth.user')
                .select([
                    'id',
                    'nik',
                    'name',
                    sql<LensaAccount | null>`lensa_acount`.as('lensa_acount'),
                ])
                .where('lensa_acount', 'is not', null);

            if (cleanNik) {
                rowsQuery = rowsQuery.where('nik', '=', cleanNik);
            } else {
                rowsQuery = rowsQuery.where(sql`TRIM(lensa_acount->>'username')`, '=', cleanUser);
            }

            const rawRows = await rowsQuery.execute();
            const rows = rawRows.filter(isLinkedLensaUserRow);
            if (rows.length === 0) return;

            const authError: LensaAccountAuthError = {
                code: params.code,
                message: params.message,
                occurred_at: new Date().toISOString(),
            };

            let updatedAny = false;
            for (const row of rows) {
                const account = row.lensa_acount;
                const rowUsername = account?.username?.trim();
                if (!account || !rowUsername) continue;

                let shouldMark = false;
                let effectiveError = authError;

                if (params.code === 'LENSA_DECRYPT_FAILED') {
                    // Re-verify ciphertext is still undecryptable so a stale fire-and-forget alert
                    // cannot mark a freshly saved valid credential.
                    const dec = safeDecryptLensa(account.password);
                    shouldMark = !dec.ok;
                } else if (cleanNik || params.code === 'LENSA_ACCOUNT_LOCKED') {
                    shouldMark = true;
                } else if (params.password) {
                    const dec = safeDecryptLensa(account.password);
                    if (!dec.ok) {
                        shouldMark = true;
                        effectiveError = {
                            code: 'LENSA_DECRYPT_FAILED',
                            message: LENSA_DECRYPT_FAILED_MESSAGE,
                            occurred_at: authError.occurred_at,
                        };
                    } else if (dec.value === params.password) {
                        shouldMark = true;
                    }
                } else {
                    shouldMark = true;
                }

                if (!shouldMark) continue;

                // Atomic SQL jsonb_set guarded by matching username+password ciphertext so
                // concurrent saveLensaAccount writes never get overwritten.
                await db
                    .updateTable('auth.user')
                    .set({
                        lensa_acount: sql<LensaAccount>`CASE WHEN TRIM(lensa_acount->>'username') = ${rowUsername} AND (lensa_acount->>'password') IS NOT DISTINCT FROM ${account.password} THEN jsonb_set(lensa_acount, '{auth_error}', CAST(${JSON.stringify(effectiveError)} AS JSONB), true) ELSE lensa_acount END`,
                    })
                    .where('id', '=', row.id)
                    .execute();
                updatedAny = true;
            }

            if (updatedAny) {
                invalidateNotificationCache();
            }
        },

        async clearLensaAccountAuthError(params) {
            const cleanUser = params.username.trim();
            if (!cleanUser) return;

            const rawRows = await db
                .selectFrom('auth.user')
                .select([
                    'id',
                    'nik',
                    'name',
                    sql<LensaAccount | null>`lensa_acount`.as('lensa_acount'),
                ])
                .where('lensa_acount', 'is not', null)
                .where(sql`TRIM(lensa_acount->>'username')`, '=', cleanUser)
                .where(sql`lensa_acount->'auth_error'`, 'is not', null)
                .execute();

            const rows = rawRows.filter(isLinkedLensaUserRow);
            if (rows.length === 0) return;

            let clearedAny = false;
            for (const row of rows) {
                const account = row.lensa_acount;
                if (!account?.auth_error) continue;

                if (params.password) {
                    const dec = safeDecryptLensa(account.password);
                    if (!dec.ok || dec.value !== params.password) {
                        continue;
                    }
                }

                // Atomic JSONB key removal guarded by matching username+password ciphertext.
                await db
                    .updateTable('auth.user')
                    .set({
                        lensa_acount: sql<LensaAccount>`CASE WHEN TRIM(lensa_acount->>'username') = ${cleanUser} AND (lensa_acount->>'password') IS NOT DISTINCT FROM ${account.password} THEN lensa_acount - 'auth_error' ELSE lensa_acount END`,
                    })
                    .where('id', '=', row.id)
                    .execute();
                clearedAny = true;
            }

            if (clearedAny) {
                invalidateNotificationCache();
            }
        },

        async getOwnLensaCredentialIssue(nik) {
            const cleanNik = nik.trim();
            if (!cleanNik || cleanNik === 'system') return null;

            const row = await db
                .selectFrom('auth.user')
                .select([
                    'id',
                    'nik',
                    'name',
                    sql<LensaAccount | null>`lensa_acount`.as('lensa_acount'),
                ])
                .where('nik', '=', cleanNik)
                .where('lensa_acount', 'is not', null)
                .executeTakeFirst();

            if (!row || !isLinkedLensaUserRow(row)) return null;
            return resolveRowLensaIssue(row);
        },

        async listLensaCredentialIssues() {
            const rawRows = await db
                .selectFrom('auth.user')
                .select([
                    'id',
                    'nik',
                    'name',
                    sql<LensaAccount | null>`lensa_acount`.as('lensa_acount'),
                ])
                .where('lensa_acount', 'is not', null)
                .orderBy('name', 'asc')
                .limit(LENSA_ISSUES_LIST_LIMIT)
                .execute();

            const rows = rawRows.filter(isLinkedLensaUserRow);
            const resolved = await Promise.all(rows.map((row) => resolveRowLensaIssue(row)));
            return resolved.filter((item): item is LensaCredentialIssueRecord => item !== null);
        },
    };
}

/**
 * Singleton repository instance bound to the default database connection.
 */
export const userRepository = createUserRepository(db);
