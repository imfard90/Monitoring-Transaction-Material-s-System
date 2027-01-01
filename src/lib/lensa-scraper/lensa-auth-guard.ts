import crypto from 'node:crypto';
import { actionLogger } from '@/lib/logger';
import { redis } from '@/lib/redis';

export type LensaAuthErrorCode =
    | 'LENSA_INVALID_CREDENTIALS'
    | 'LENSA_ACCOUNT_LOCKED'
    | 'LENSA_AUTH_COOLDOWN'
    | 'LENSA_LOGIN_PAGE_ERROR';

export interface LensaAuthGuardIssue {
    code: 'LENSA_INVALID_CREDENTIALS' | 'LENSA_ACCOUNT_LOCKED' | 'LENSA_AUTH_COOLDOWN';
    message: string;
    occurredAt?: string;
}

export const LENSA_SESSION_KEY_PREFIX = 'lensa_session:';
const LENSA_CRED_FAIL_KEY_PREFIX = 'lensa_auth_fail:';
const LENSA_AUTH_STATE_KEY_PREFIX = 'lensa_auth_state:';

export const LENSA_CRED_FAIL_TTL_SECONDS = 24 * 60 * 60;
export const LENSA_ACCOUNT_LOCK_TTL_SECONDS = 60 * 60;
export const LENSA_STRIKE_COOLDOWN_TTL_SECONDS = 60 * 60;
export const MAX_USER_STRIKES_BEFORE_COOLDOWN = 2;

const AUTH_ERROR_CODES = new Set<string>([
    'LENSA_INVALID_CREDENTIALS',
    'LENSA_ACCOUNT_LOCKED',
    'LENSA_AUTH_COOLDOWN',
    'LENSA_LOGIN_PAGE_ERROR',
]);

export class LensaAuthError extends Error {
    readonly code: LensaAuthErrorCode;
    readonly username: string;
    readonly credentialDigest?: string;

    constructor(
        code: LensaAuthErrorCode,
        username: string,
        message: string,
        credentialDigest?: string
    ) {
        super(message);
        this.name = 'LensaAuthError';
        this.code = code;
        this.username = username;
        this.credentialDigest = credentialDigest;
    }
}

export function isLensaAuthError(err: unknown): err is LensaAuthError {
    if (err instanceof LensaAuthError) return true;
    if (err && typeof err === 'object' && 'code' in err) {
        const code = (err as { code?: unknown }).code;
        return typeof code === 'string' && AUTH_ERROR_CODES.has(code);
    }
    return false;
}

export function isLensaAccountLockedError(err: unknown): boolean {
    if (isLensaAuthError(err) && err.code === 'LENSA_ACCOUNT_LOCKED') {
        return true;
    }
    if (err && typeof err === 'object' && 'code' in err) {
        if ((err as { code?: unknown }).code === 'LENSA_ACCOUNT_LOCKED') return true;
    }
    const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
    return /terkunci|locked|terblokir/i.test(msg);
}

export function computeLensaCredentialDigest(username: string, password: string): string {
    return crypto
        .createHash('sha256')
        .update(`${username.trim()}\0${password}`)
        .digest('hex')
        .slice(0, 16);
}

export function classifyLensaLoginFailure(
    detailText: string
): 'LENSA_ACCOUNT_LOCKED' | 'LENSA_INVALID_CREDENTIALS' {
    if (/terkunci|locked|terblokir|blocked|suspend|dinonaktifkan/i.test(detailText)) {
        return 'LENSA_ACCOUNT_LOCKED';
    }
    return 'LENSA_INVALID_CREDENTIALS';
}

interface LensaAuthGuardState {
    strikes: number;
    failedDigests: string[];
    explicitSsoLock?: boolean;
    lockedUntil?: number;
    lockReason?: string;
    updatedAt: number;
}

function credFailKey(username: string, digest: string): string {
    return `${LENSA_CRED_FAIL_KEY_PREFIX}${username}:${digest}`;
}

function authStateKey(username: string): string {
    return `${LENSA_AUTH_STATE_KEY_PREFIX}${username}`;
}

function sessionKey(username: string): string {
    return `${LENSA_SESSION_KEY_PREFIX}${username}`;
}

async function safeRedisGet(key: string): Promise<string | null> {
    if (typeof (redis as { get?: unknown })?.get !== 'function') return null;
    try {
        return await redis.get(key);
    } catch {
        return null;
    }
}

async function safeRedisSet(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (typeof (redis as { set?: unknown })?.set !== 'function') return;
    try {
        await redis.set(key, value, 'EX', ttlSeconds);
    } catch {
        // Ignore Redis persistence errors so auth flow stays resilient
    }
}

async function safeRedisDel(key: string): Promise<void> {
    if (typeof (redis as { del?: unknown })?.del !== 'function') return;
    try {
        await redis.del(key);
    } catch {
        // Ignore Redis delete errors
    }
}

async function readAuthState(username: string): Promise<LensaAuthGuardState | null> {
    const raw = await safeRedisGet(authStateKey(username));
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as Partial<LensaAuthGuardState>;
        if (!parsed || typeof parsed !== 'object') return null;
        return {
            strikes: typeof parsed.strikes === 'number' ? parsed.strikes : 0,
            failedDigests: Array.isArray(parsed.failedDigests)
                ? parsed.failedDigests.filter((d): d is string => typeof d === 'string')
                : [],
            explicitSsoLock: Boolean(parsed.explicitSsoLock),
            lockedUntil: typeof parsed.lockedUntil === 'number' ? parsed.lockedUntil : undefined,
            lockReason: typeof parsed.lockReason === 'string' ? parsed.lockReason : undefined,
            updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
        };
    } catch {
        return null;
    }
}

/**
 * Memeriksa circuit breaker Redis sebelum melakukan login ke Lensa/SSO:
 * 1. Jika username sedang berstatus terkunci atau melewati batas strike aman (< 3x SSO lockout), langsung ditolak tanpa hit SSO.
 * 2. Jika pasangan (username, password) yang sama persis sudah gagal sebelumnya, langsung ditolak (cooldown 24 jam) sehingga failback bisa langsung mencoba kandidat PIC berikutnya.
 */
export async function assertCanAttemptLensaLogin(
    username: string,
    password: string
): Promise<void> {
    const cleanUser = username.trim();
    if (!cleanUser || !password) {
        throw new LensaAuthError(
            'LENSA_INVALID_CREDENTIALS',
            cleanUser,
            'Username dan password Lensa wajib diisi untuk autentikasi.'
        );
    }

    const digest = computeLensaCredentialDigest(cleanUser, password);
    const state = await readAuthState(cleanUser);

    if (state?.lockedUntil && state.lockedUntil > Date.now()) {
        if (state.explicitSsoLock) {
            throw new LensaAuthError(
                'LENSA_ACCOUNT_LOCKED',
                cleanUser,
                state.lockReason ||
                    `Akun Lensa [${cleanUser}] sedang cooldown karena dilaporkan terkunci di SSO. Silakan unlock/update di SSO lalu simpan ulang kredensial di Profil MTMS.`,
                digest
            );
        }
        throw new LensaAuthError(
            'LENSA_AUTH_COOLDOWN',
            cleanUser,
            state.lockReason ||
                `Autentikasi akun Lensa [${cleanUser}] ditahan sementara (batas ${MAX_USER_STRIKES_BEFORE_COOLDOWN}x gagal berbeda tercapai) untuk mencegah akun terkunci di SSO.`,
            digest
        );
    }

    const failedCredRaw = await safeRedisGet(credFailKey(cleanUser, digest));
    if (failedCredRaw) {
        let prevMsg = `Kredensial Lensa [${cleanUser}] sudah ditandai gagal sebelumnya; melewati retry SSO agar akun tidak terkunci.`;
        try {
            const parsed = JSON.parse(failedCredRaw) as { message?: string };
            if (parsed?.message) {
                prevMsg = `${parsed.message} (ditahan sementara agar tidak mengunci akun SSO)`;
            }
        } catch {
            // Keep default message
        }
        throw new LensaAuthError('LENSA_AUTH_COOLDOWN', cleanUser, prevMsg, digest);
    }
}

/**
 * Mencatat kegagalan autentikasi (password salah atau akun terkunci) ke Redis dan menghapus cache sesi.
 */
export async function recordLensaAuthFailure(params: {
    username: string;
    password: string;
    code: 'LENSA_INVALID_CREDENTIALS' | 'LENSA_ACCOUNT_LOCKED';
    message: string;
}): Promise<void> {
    const cleanUser = params.username.trim();
    if (!cleanUser) return;

    const digest = computeLensaCredentialDigest(cleanUser, params.password);
    await safeRedisDel(sessionKey(cleanUser));

    const prev = await readAuthState(cleanUser);
    const prevDigests = prev?.failedDigests ?? [];
    const alreadyCounted = prevDigests.includes(digest);
    const nextDigests = alreadyCounted ? prevDigests : [...prevDigests.slice(-9), digest];
    const nextStrikes = alreadyCounted ? (prev?.strikes ?? 1) : (prev?.strikes ?? 0) + 1;

    if (params.code === 'LENSA_ACCOUNT_LOCKED') {
        const nextState: LensaAuthGuardState = {
            strikes: nextStrikes,
            failedDigests: nextDigests,
            explicitSsoLock: true,
            lockedUntil: Date.now() + LENSA_ACCOUNT_LOCK_TTL_SECONDS * 1000,
            lockReason: params.message,
            updatedAt: Date.now(),
        };
        await safeRedisSet(
            authStateKey(cleanUser),
            JSON.stringify(nextState),
            LENSA_ACCOUNT_LOCK_TTL_SECONDS
        );
        actionLogger.warn(
            `[LENSA-AUTH-GUARD] Akun [${cleanUser}] ditandai TERKUNCI (cooldown ${LENSA_ACCOUNT_LOCK_TTL_SECONDS / 60}m): ${params.message}`
        );
        return;
    }

    await safeRedisSet(
        credFailKey(cleanUser, digest),
        JSON.stringify({
            code: params.code,
            message: params.message,
            failedAt: new Date().toISOString(),
        }),
        LENSA_CRED_FAIL_TTL_SECONDS
    );

    const hitStrikeLimit = nextStrikes >= MAX_USER_STRIKES_BEFORE_COOLDOWN;
    const nextState: LensaAuthGuardState = {
        strikes: nextStrikes,
        failedDigests: nextDigests,
        explicitSsoLock: false,
        lockedUntil: hitStrikeLimit
            ? Date.now() + LENSA_STRIKE_COOLDOWN_TTL_SECONDS * 1000
            : prev?.lockedUntil,
        lockReason: hitStrikeLimit
            ? `Autentikasi akun [${cleanUser}] ditahan sementara setelah ${nextStrikes} kredensial berbeda gagal untuk mencegah lockout 3x di SSO.`
            : prev?.lockReason,
        updatedAt: Date.now(),
    };

    await safeRedisSet(
        authStateKey(cleanUser),
        JSON.stringify(nextState),
        LENSA_STRIKE_COOLDOWN_TTL_SECONDS
    );

    actionLogger.warn(
        `[LENSA-AUTH-GUARD] Kredensial [${cleanUser}] (${digest.slice(0, 6)}...) ditandai gagal (${nextStrikes}/${MAX_USER_STRIKES_BEFORE_COOLDOWN} strike aman). ${hitStrikeLimit ? 'Username masuk cooldown anti-lockout!' : 'Failback ke kandidat lain dengan password/akun berbeda tetap diizinkan.'}`
    );
}

/**
 * Membersihkan state gagal/strike setelah login Lensa berhasil.
 */
export async function recordLensaAuthSuccess(username: string, password: string): Promise<void> {
    const cleanUser = username.trim();
    if (!cleanUser) return;
    const digest = computeLensaCredentialDigest(cleanUser, password);
    await Promise.all([
        safeRedisDel(authStateKey(cleanUser)),
        safeRedisDel(credFailKey(cleanUser, digest)),
    ]);
}

/**
 * Membersihkan cache sesi & guard lock/strike ketika user memperbarui akun Lensa di Profil MTMS.
 */
export async function clearLensaAuthGuards(username: string, password?: string): Promise<void> {
    const cleanUser = username.trim();
    if (!cleanUser) return;
    const ops: Array<Promise<void>> = [
        safeRedisDel(sessionKey(cleanUser)),
        safeRedisDel(authStateKey(cleanUser)),
    ];
    if (password) {
        const digest = computeLensaCredentialDigest(cleanUser, password);
        ops.push(safeRedisDel(credFailKey(cleanUser, digest)));
    }
    await Promise.all(ops);
}

/**
 * Menginspeksi status kendala autentikasi aktif di Redis secara read-only
 * untuk kredensial Lensa tertentu tanpa memicu login SSO.
 */
export async function inspectLensaAuthGuardIssue(
    username: string,
    password?: string
): Promise<LensaAuthGuardIssue | null> {
    const cleanUser = username.trim();
    if (!cleanUser) return null;

    const state = await readAuthState(cleanUser);
    if (state?.lockedUntil && state.lockedUntil > Date.now()) {
        if (state.explicitSsoLock) {
            return {
                code: 'LENSA_ACCOUNT_LOCKED',
                message:
                    state.lockReason ||
                    `Akun Lensa [${cleanUser}] terkunci di SSO. Silakan unlock dan perbarui kredensial di Profil MTMS.`,
                occurredAt: new Date(state.updatedAt).toISOString(),
            };
        }
        return {
            code: 'LENSA_AUTH_COOLDOWN',
            message:
                state.lockReason ||
                `Autentikasi akun Lensa [${cleanUser}] sedang cooldown untuk mencegah akun terkunci di SSO.`,
            occurredAt: new Date(state.updatedAt).toISOString(),
        };
    }

    if (password) {
        const digest = computeLensaCredentialDigest(cleanUser, password);
        const failedCredRaw = await safeRedisGet(credFailKey(cleanUser, digest));
        if (failedCredRaw) {
            const fallbackMsg = `Kredensial Lensa [${cleanUser}] gagal login sebelumnya. Harap perbarui di Profil MTMS.`;
            try {
                const parsed: unknown = JSON.parse(failedCredRaw);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    return { code: 'LENSA_INVALID_CREDENTIALS', message: fallbackMsg };
                }
                const record = parsed as Record<string, unknown>;
                const code =
                    record.code === 'LENSA_ACCOUNT_LOCKED'
                        ? 'LENSA_ACCOUNT_LOCKED'
                        : 'LENSA_INVALID_CREDENTIALS';
                const message =
                    typeof record.message === 'string' && record.message.trim()
                        ? record.message
                        : fallbackMsg;
                const occurredAt =
                    typeof record.failedAt === 'string' ? record.failedAt : undefined;
                return { code, message, occurredAt };
            } catch {
                return {
                    code: 'LENSA_INVALID_CREDENTIALS',
                    message: fallbackMsg,
                };
            }
        }
    }

    return null;
}
