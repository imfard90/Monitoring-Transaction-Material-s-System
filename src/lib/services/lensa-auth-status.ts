import type { LensaAuthIssueCode } from '@/lib/db/database.types';
import { actionLogger } from '@/lib/logger';

export const LENSA_DECRYPT_FAILED_MESSAGE =
    'Kredensial Lensa yang tersimpan gagal didekripsi. Silakan simpan ulang username dan password Lensa di Profil.';

/**
 * Safe non-blocking bridge that persists/clears Lensa credential failure state
 * into `auth.user.lensa_acount` via `userRepository`.
 *
 * Uses lazy import + `try/catch` so isolated unit tests (that mock only Redis or
 * omit database update mocks) and scraper fallback loops never fail if DB persistence
 * is unavailable.
 */
export async function persistLensaAuthErrorSafe(params: {
    username?: string | null;
    password?: string | null;
    nik?: string | null;
    code: LensaAuthIssueCode;
    message: string;
}): Promise<void> {
    try {
        const { userRepository } = await import('@/lib/repositories/user.repository');
        await userRepository.recordLensaAccountAuthError(params);
    } catch (err) {
        // Non-fatal: Redis circuit-breaker remains authoritative when DB persistence fails.
        actionLogger.warn(
            '[LensaAuthStatus] Gagal menyimpan status error kredensial Lensa ke DB:',
            {
                code: params.code,
                username: params.username ?? null,
                nik: params.nik ?? null,
                error: err instanceof Error ? err.message : String(err),
            }
        );
        actionLogger.warn(
            '[LensaAuthStatus] Gagal menyimpan status error kredensial Lensa ke DB:',
            {
                code: params.code,
                username: params.username ?? null,
                nik: params.nik ?? null,
                error: err instanceof Error ? err.message : String(err),
            }
        );
    }
}

export async function clearLensaAuthErrorSafe(params: {
    username: string;
    password?: string;
}): Promise<void> {
    try {
        const { userRepository } = await import('@/lib/repositories/user.repository');
        await userRepository.clearLensaAccountAuthError(params);
    } catch (err) {
        // Non-fatal
        actionLogger.warn(
            '[LensaAuthStatus] Gagal membersihkan status error kredensial Lensa di DB:',
            {
                username: params.username,
                error: err instanceof Error ? err.message : String(err),
            }
        );
        actionLogger.warn(
            '[LensaAuthStatus] Gagal membersihkan status error kredensial Lensa di DB:',
            {
                username: params.username,
                error: err instanceof Error ? err.message : String(err),
            }
        );
    }
}
