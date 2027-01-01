import { sql } from 'kysely';
import { decryptLensaPassword } from '@/lib/crypto/decrypt-lensa';
import { db } from '@/lib/db/db';
import { actionLogger } from '@/lib/logger';
import {
    LENSA_DECRYPT_FAILED_MESSAGE,
    persistLensaAuthErrorSafe,
} from '@/lib/services/lensa-auth-status';

/**
 * Resolve Lensa credentials for a warehouse: checks PIC 1 first, fallback to PIC 2.
 * Kept in a server-only helper (not `'use server'`) so decrypted credentials
 * are never exposed as a callable Server Action endpoint.
 */
export async function resolveWarehouseLensaCredentials(
    whId: number
): Promise<{ username: string; password: string; picNik: string } | null> {
    const wh = await db
        .selectFrom('inventory.mas_wh')
        .select(['id', 'name', 'pic_1', 'pic_2'])
        .where('id', '=', whId)
        .executeTakeFirst();

    if (!wh) return null;

    for (const picNik of [wh.pic_1, wh.pic_2]) {
        if (!picNik) continue;

        const picUser = await db
            .selectFrom('auth.user')
            .select([
                sql<string | null>`lensa_acount->>'username'`.as('lensa_username'),
                sql<string | null>`lensa_acount->>'password'`.as('lensa_password'),
            ])
            .where('nik', '=', picNik)
            .where(sql`lensa_acount->>'username'`, 'is not', null)
            .where(sql`lensa_acount->>'password'`, 'is not', null)
            .executeTakeFirst();

        if (picUser?.lensa_username && picUser?.lensa_password) {
            try {
                const decrypted = decryptLensaPassword(picUser.lensa_password);
                if (decrypted) {
                    return {
                        username: picUser.lensa_username,
                        password: decrypted,
                        picNik,
                    };
                }
            } catch (err) {
                actionLogger.warn(
                    `[OutSap] Gagal mendekripsi password Lensa untuk PIC ${picNik}:`,
                    { error: err instanceof Error ? err.message : String(err) }
                );
                void persistLensaAuthErrorSafe({
                    nik: picNik,
                    username: picUser.lensa_username,
                    code: 'LENSA_DECRYPT_FAILED',
                    message: LENSA_DECRYPT_FAILED_MESSAGE,
                });
            }
        }
    }

    return null;
}
