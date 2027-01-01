import { sql } from 'kysely';
import { db } from '@/lib/db/db';
import { actionLogger } from '@/lib/logger';
import {
    LENSA_DECRYPT_FAILED_MESSAGE,
    persistLensaAuthErrorSafe,
} from '@/lib/services/lensa-auth-status';
import { findMatchingMasterWarehouse } from '@/lib/warehouse-helper';
import { decryptLensaPassword } from './lensa-crypto';

export interface LensaCredentialCandidate {
    username: string;
    password: string;
    picNik?: string;
    source: 'pic1' | 'pic2' | 'user' | 'system';
}

export interface WarehouseLensaTask {
    warehouseId: number;
    warehouseName: string;
    pic1Nik: string | null;
    pic2Nik: string | null;
    candidates: LensaCredentialCandidate[];
}

export interface ResolveLensaCandidatesParams {
    warehouseId?: number | null;
    warehouseName?: string | null;
    sessionNik?: string | null;
    userId?: string | null;
    includeSystemFallback?: boolean;
}

function parseUpdatedAtMs(raw: string | null | undefined): number {
    if (!raw) return 0;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : 0;
}

/**
 * Kolektor kandidat kredensial Lensa:
 * - Menduplikasi berdasarkan pasangan `(username, password)`, bukan username saja.
 *   Jika PIC 1 dan PIC 2 memakai username Lensa yang sama dengan password berbeda
 *   (mis. salah satu baru update password), keduanya tetap masuk daftar failback.
 * - Jika ada beberapa kandidat dengan username yang sama dan memiliki timestamp `updated_at`,
 *   kandidat yang paling baru diperbarui diprioritaskan pada slot username tersebut.
 */
function createCandidateCollector() {
    const seenCredentials = new Set<string>();
    const entries: Array<{
        index: number;
        updatedAtMs: number;
        candidate: LensaCredentialCandidate;
    }> = [];

    return {
        add(
            username: string | null | undefined,
            encryptedPassword: string | null | undefined,
            source: LensaCredentialCandidate['source'],
            picNik?: string,
            updatedAt?: string | null
        ) {
            const u = (username || '').trim();
            if (!u || !encryptedPassword) return;

            let password: string;
            try {
                password = decryptLensaPassword(encryptedPassword);
            } catch (err) {
                actionLogger.warn(
                    `[LensaCredentials] Gagal mendekripsi password Lensa untuk ${source} (${u}${picNik ? ` - NIK: ${picNik}` : ''}):`,
                    { error: err instanceof Error ? err.message : String(err) }
                );
                void persistLensaAuthErrorSafe({
                    nik: picNik,
                    username: u,
                    code: 'LENSA_DECRYPT_FAILED',
                    message: LENSA_DECRYPT_FAILED_MESSAGE,
                });
                return;
            }

            if (!password) return;
            const credKey = `${u}\0${password}`;
            if (seenCredentials.has(credKey)) return;

            seenCredentials.add(credKey);
            const candidate: LensaCredentialCandidate = {
                username: u,
                password,
                picNik: picNik ? picNik.trim() : undefined,
                source,
            };
            entries.push({
                index: entries.length,
                updatedAtMs: parseUpdatedAtMs(updatedAt),
                candidate,
            });
        },

        toCandidates(): LensaCredentialCandidate[] {
            const byUser = new Map<string, typeof entries>();
            for (const entry of entries) {
                const list = byUser.get(entry.candidate.username) || [];
                list.push(entry);
                byUser.set(entry.candidate.username, list);
            }

            const result: LensaCredentialCandidate[] = entries.map((e) => e.candidate);
            for (const group of byUser.values()) {
                if (group.length <= 1) continue;
                const hasTimestamps = group.some((g) => g.updatedAtMs > 0);
                if (!hasTimestamps) continue;
                const slots = group.map((g) => g.index);
                const sorted = [...group].sort(
                    (a, b) => b.updatedAtMs - a.updatedAtMs || a.index - b.index
                );
                slots.forEach((slotIdx, pos) => {
                    result[slotIdx] = sorted[pos].candidate;
                });
            }
            return result;
        },
    };
}

/**
 * Mengambil seluruh gudang operasional beserta kandidat akun Lensa (PIC 1 lalu PIC 2).
 * Digunakan secara terpadu oleh seluruh batch scraping / cronjob:
 * - Out Lensa Header & Detail
 * - WO Lensa Header & Detail
 * - WO Lensa Nightly Scrape
 * - Bulk Stock Scraper
 */
export async function getActiveWarehousesWithLensaCandidates(options?: {
    warehouseIds?: number[];
}): Promise<WarehouseLensaTask[]> {
    let whQuery = db
        .selectFrom('inventory.mas_wh')
        .select(['id', 'name', 'pic_1', 'pic_2'])
        .orderBy('id', 'asc');

    if (options?.warehouseIds && options.warehouseIds.length > 0) {
        whQuery = whQuery.where(
            sql<boolean>`${sql.ref('id')} = ANY(${options.warehouseIds}::int[])`
        );
    } else {
        whQuery = whQuery.where((eb) =>
            eb.or([eb('pic_1', 'is not', null), eb('pic_2', 'is not', null)])
        );
    }

    const whs = await whQuery.execute();
    if (whs.length === 0) return [];

    const usersWithLensa = await db
        .selectFrom('auth.user as u')
        .where('u.lensa_acount', 'is not', null)
        .select(['u.id', 'u.nik', 'u.lensa_acount'])
        .execute();

    const userByNik = new Map<string, (typeof usersWithLensa)[number]>();
    for (const u of usersWithLensa) {
        if (u.nik) userByNik.set(u.nik.trim(), u);
    }

    const tasks: WarehouseLensaTask[] = [];

    for (const w of whs) {
        const pic1Nik = w.pic_1 ? String(w.pic_1).trim() : null;
        const pic2Nik = w.pic_2 ? String(w.pic_2).trim() : null;

        const collector = createCandidateCollector();

        if (pic1Nik) {
            const u1 = userByNik.get(pic1Nik);
            collector.add(
                u1?.lensa_acount?.username,
                u1?.lensa_acount?.password,
                'pic1',
                pic1Nik,
                u1?.lensa_acount?.updated_at
            );
        }
        if (pic2Nik) {
            const u2 = userByNik.get(pic2Nik);
            collector.add(
                u2?.lensa_acount?.username,
                u2?.lensa_acount?.password,
                'pic2',
                pic2Nik,
                u2?.lensa_acount?.updated_at
            );
        }

        const candidates = collector.toCandidates();
        if (candidates.length > 0) {
            tasks.push({
                warehouseId: w.id,
                warehouseName: w.name,
                pic1Nik,
                pic2Nik,
                candidates,
            });
        } else {
            actionLogger.warn(
                `[LensaCredentials] Gudang "${w.name}" (id=${w.id}) dilewati: Tidak ada akun Lensa valid pada PIC 1 maupun PIC 2.`
            );
        }
    }

    return tasks;
}

/**
 * Mengambil seluruh kandidat kredensial Lensa yang tersedia secara berurutan:
 * 1. PIC 1 gudang (prioritas utama)
 * 2. PIC 2 gudang (fallback jika PIC 1 gagal / belum terhubung, termasuk jika username sama tapi password berbeda)
 * 3. User login (jika ada session/user)
 * 4. Akun Lensa aktif lainnya di sistem
 */
export async function getWarehouseLensaCandidates(
    params: ResolveLensaCandidatesParams = {}
): Promise<LensaCredentialCandidate[]> {
    const collector = createCandidateCollector();

    // 1 & 2: Cari master warehouse
    let targetWh: { id: number; name: string; pic_1: string | null; pic_2: string | null } | null =
        null;

    if (params.warehouseId) {
        targetWh =
            (await db
                .selectFrom('inventory.mas_wh')
                .select(['id', 'name', 'pic_1', 'pic_2'])
                .where('id', '=', params.warehouseId)
                .executeTakeFirst()) || null;
    }

    if (!targetWh && params.warehouseName) {
        const allWhs = await db
            .selectFrom('inventory.mas_wh')
            .select(['id', 'name', 'pic_1', 'pic_2'])
            .execute();
        targetWh = findMatchingMasterWarehouse(params.warehouseName, allWhs) || null;
    }

    if (!targetWh && params.sessionNik) {
        const sessionNik = params.sessionNik;
        targetWh =
            (await db
                .selectFrom('inventory.mas_wh')
                .select(['id', 'name', 'pic_1', 'pic_2'])
                .where((eb) => eb.or([eb('pic_1', '=', sessionNik), eb('pic_2', '=', sessionNik)]))
                .executeTakeFirst()) || null;
    }

    if (targetWh) {
        // PIC 1 first
        if (targetWh.pic_1) {
            const pic1User = await db
                .selectFrom('auth.user')
                .select([
                    sql<string | null>`lensa_acount->>'username'`.as('lensa_username'),
                    sql<string | null>`lensa_acount->>'password'`.as('lensa_password'),
                    sql<string | null>`lensa_acount->>'updated_at'`.as('lensa_updated_at'),
                ])
                .where('nik', '=', targetWh.pic_1)
                .executeTakeFirst();
            if (pic1User) {
                collector.add(
                    pic1User.lensa_username,
                    pic1User.lensa_password,
                    'pic1',
                    targetWh.pic_1,
                    pic1User.lensa_updated_at
                );
            }
        }

        // PIC 2 fallback
        if (targetWh.pic_2) {
            const pic2User = await db
                .selectFrom('auth.user')
                .select([
                    sql<string | null>`lensa_acount->>'username'`.as('lensa_username'),
                    sql<string | null>`lensa_acount->>'password'`.as('lensa_password'),
                    sql<string | null>`lensa_acount->>'updated_at'`.as('lensa_updated_at'),
                ])
                .where('nik', '=', targetWh.pic_2)
                .executeTakeFirst();
            if (pic2User) {
                collector.add(
                    pic2User.lensa_username,
                    pic2User.lensa_password,
                    'pic2',
                    targetWh.pic_2,
                    pic2User.lensa_updated_at
                );
            }
        }
    }

    // 3: User login fallback
    if (params.userId) {
        const userObj = await db
            .selectFrom('auth.user')
            .select([
                sql<string | null>`lensa_acount->>'username'`.as('lensa_username'),
                sql<string | null>`lensa_acount->>'password'`.as('lensa_password'),
                sql<string | null>`lensa_acount->>'updated_at'`.as('lensa_updated_at'),
                'nik',
            ])
            .where('id', '=', params.userId)
            .executeTakeFirst();
        if (userObj) {
            collector.add(
                userObj.lensa_username,
                userObj.lensa_password,
                'user',
                userObj.nik || undefined,
                userObj.lensa_updated_at
            );
        }
    }

    if (params.sessionNik) {
        const userObj = await db
            .selectFrom('auth.user')
            .select([
                sql<string | null>`lensa_acount->>'username'`.as('lensa_username'),
                sql<string | null>`lensa_acount->>'password'`.as('lensa_password'),
                sql<string | null>`lensa_acount->>'updated_at'`.as('lensa_updated_at'),
            ])
            .where('nik', '=', params.sessionNik)
            .executeTakeFirst();
        if (userObj) {
            collector.add(
                userObj.lensa_username,
                userObj.lensa_password,
                'user',
                params.sessionNik,
                userObj.lensa_updated_at
            );
        }
    }

    // 4: System active users fallback
    if (params.includeSystemFallback !== false) {
        const anyUsers = await db
            .selectFrom('auth.user')
            .select([
                sql<string | null>`lensa_acount->>'username'`.as('lensa_username'),
                sql<string | null>`lensa_acount->>'password'`.as('lensa_password'),
                sql<string | null>`lensa_acount->>'updated_at'`.as('lensa_updated_at'),
                'nik',
            ])
            .where('lensa_acount', 'is not', null)
            .where(sql`lensa_acount->>'username'`, 'is not', null)
            .where(sql`lensa_acount->>'password'`, 'is not', null)
            .execute();

        for (const u of anyUsers) {
            collector.add(
                u.lensa_username,
                u.lensa_password,
                'system',
                u.nik || undefined,
                u.lensa_updated_at
            );
        }
    }

    const candidates = collector.toCandidates();

    // 5: Environment variable fallback (jika ada)
    if (candidates.length === 0 && process.env.LENSA_USERNAME && process.env.LENSA_PASSWORD) {
        const u = process.env.LENSA_USERNAME.trim();
        candidates.push({
            username: u,
            password: process.env.LENSA_PASSWORD,
            source: 'system',
        });
    }

    return candidates;
}

function isLockedAuthFailure(errOrMsg: unknown): boolean {
    if (errOrMsg && typeof errOrMsg === 'object' && 'code' in errOrMsg) {
        if ((errOrMsg as { code?: unknown }).code === 'LENSA_ACCOUNT_LOCKED') {
            return true;
        }
    }
    const msg =
        errOrMsg instanceof Error ? errOrMsg.message : typeof errOrMsg === 'string' ? errOrMsg : '';
    return /terkunci|locked|terblokir/i.test(msg);
}

/**
 * Menjalankan operasi scraping Lensa dengan mencoba kandidat kredensial satu per satu.
 * Jika kandidat pertama (misal PIC 1) gagal login / error sesi, otomatis mencoba PIC 2, dst.
 * Bila suatu username dilaporkan terkunci di SSO, kandidat berikutnya yang memakai username
 * yang sama dilewati agar tidak memperpanjang/mengulang percobaan ke akun terkunci.
 */
export async function executeWithLensaFallback<T>(
    candidates: LensaCredentialCandidate[],
    operation: (creds: LensaCredentialCandidate) => Promise<T>,
    contextLabel: string = 'Scraper'
): Promise<T> {
    if (!candidates || candidates.length === 0) {
        throw new Error(
            'Tidak ada akun Lensa yang terhubung (PIC 1 / PIC 2 gudang atau sistem belum terhubung di profil).'
        );
    }

    let lastError: Error | null = null;
    const lockedUsernames = new Set<string>();

    for (let i = 0; i < candidates.length; i++) {
        const creds = candidates[i];
        const cleanUser = creds.username.trim();
        if (lockedUsernames.has(cleanUser)) {
            actionLogger.warn(
                `[${contextLabel}] Melewati kandidat ${creds.source.toUpperCase()} (${creds.username}) karena username tersebut dilaporkan terkunci di SSO.`
            );
            continue;
        }

        try {
            actionLogger.info(
                `[${contextLabel}] Mencoba Lensa via ${creds.source.toUpperCase()} (${creds.username}${creds.picNik ? ` - NIK: ${creds.picNik}` : ''})...`
            );
            const result = await operation(creds);

            // Periksa jika result mengembalikan objek dengan error auth/login
            if (
                result &&
                typeof result === 'object' &&
                'error' in result &&
                typeof (result as Record<string, unknown>).error === 'string'
            ) {
                const errMsg = (result as Record<string, unknown>).error as string;
                const lower = errMsg.toLowerCase();
                const isAuthOrLoginError =
                    lower.includes('login') ||
                    lower.includes('sesi') ||
                    lower.includes('password') ||
                    lower.includes('username') ||
                    lower.includes('tertahan') ||
                    lower.includes('terputus') ||
                    lower.includes('unauthorized') ||
                    lower.includes('terkunci') ||
                    lower.includes('locked') ||
                    lower.includes('salah') ||
                    lower.includes('kredensial') ||
                    lower.includes('credential') ||
                    lower.includes('cooldown');

                if (isAuthOrLoginError) {
                    if (isLockedAuthFailure(errMsg)) {
                        lockedUsernames.add(cleanUser);
                    }
                    const next = candidates
                        .slice(i + 1)
                        .find((c) => !lockedUsernames.has(c.username.trim()));
                    if (next) {
                        actionLogger.warn(
                            `[${contextLabel}] Akun ${creds.username} (${creds.source}) gagal: "${errMsg}". Otomatis fallback ke ${next.source.toUpperCase()} (${next.username})...`
                        );
                        lastError = new Error(errMsg);
                        continue;
                    }
                }
            }

            return result;
        } catch (err: unknown) {
            lastError = err instanceof Error ? err : new Error(String(err));
            if (isLockedAuthFailure(err)) {
                lockedUsernames.add(cleanUser);
            }
            const next = candidates
                .slice(i + 1)
                .find((c) => !lockedUsernames.has(c.username.trim()));
            if (next) {
                actionLogger.warn(
                    `[${contextLabel}] Gagal pada akun ${creds.username} (${creds.source}): ${lastError.message}. Otomatis fallback ke ${next.source.toUpperCase()} (${next.username})...`
                );
            } else {
                actionLogger.error(
                    `[${contextLabel}] Seluruh kandidat akun Lensa gagal digunakan: ${lastError.message}`
                );
            }
        }
    }

    throw lastError || new Error(`Gagal memproses data Lensa untuk ${contextLabel}.`);
}
