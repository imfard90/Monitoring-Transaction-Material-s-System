import { spawn } from 'node:child_process';
import path from 'node:path';
import {
    buildScmtTokenMetaRecord,
    decryptScmtToken,
    encryptScmtToken,
    normalizeScmtBearerToken,
    parseScmtJwtMetadata,
    type ScmtJwtMetadata,
    selectBestScmtToken,
} from '@/lib/crypto/scmt-token';
import { actionLogger } from '@/lib/logger';
import { scmtSyncRepository } from '@/lib/repositories/scmt-sync.repository';
import { scraperLogRepository } from '@/lib/repositories/scraper-log.repository';

export const SCMT_NTE_SYNC_LOCK_KEY = 'lock:scmt_nte_sync';
export const SCMT_NTE_SYNC_LOCK_TTL_SECONDS = 1500; // 25 menit (covers full_enrich 20m timeout + buffer)

const DEFAULT_SCMT_API_BASE = 'https://api-item-mgt-scm.telkom.co.id';
const SCMT_BROWSER_ORIGIN = 'https://newscmt-nte.telkom.co.id';
const SCMT_USER_AGENT =
    process.env.SCMT_USER_AGENT?.trim() ||
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const RESULT_MARKER = '__SCMT_SYNC_RESULT__:';

function getScmtApiBase(): string {
    return (process.env.SCMT_API_BASE || DEFAULT_SCMT_API_BASE).trim().replace(/\/+$/, '');
}

function redactSecret(text: string, secret?: string | null): string {
    if (!text) return text;
    let safe = text.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
    if (secret && secret.length > 10) {
        safe = safe.split(secret).join('[REDACTED]');
    }
    return safe;
}

function buildScmtRequestHeaders(token: string): Record<string, string> {
    return {
        Accept: 'application/json, text/plain, */*',
        Authorization: `Bearer ${token}`,
        Origin: SCMT_BROWSER_ORIGIN,
        Referer: `${SCMT_BROWSER_ORIGIN}/`,
        'User-Agent': SCMT_USER_AGENT,
    };
}

export interface ScmtTokenProbeResult {
    ok: true;
    token: string;
    wasUpgraded: boolean;
    metadata: ScmtJwtMetadata;
    probedEndpoints: Array<{
        addressName: string;
        owner: 'tif' | 'telkom';
        scmtLocationId: number;
        itemCount: number;
    }>;
}

export interface ScmtTokenProbeError {
    ok: false;
    authRejected: boolean;
    error: string;
}

/**
 * Menguji Tokenx SCMT secara langsung terhadap masing-masing 1 endpoint aktif TIF dan TELKOM (CCAN)
 * sebelum token terenkripsi disimpan ke database.
 */
export async function verifyScmtTokenLive(
    rawToken: string
): Promise<ScmtTokenProbeResult | ScmtTokenProbeError> {
    const token = normalizeScmtBearerToken(rawToken);
    try {
        parseScmtJwtMetadata(token);
    } catch (err) {
        return {
            ok: false,
            authRejected: false,
            error: err instanceof Error ? err.message : 'Format Tokenx tidak valid.',
        };
    }

    let endpoints = await scmtSyncRepository.listActiveProbeEndpoints();
    if (endpoints.length === 0) {
        endpoints = [
            { addressName: 'tif_district_lamongan_wh', owner: 'tif', scmtLocationId: 95987176 },
            { addressName: 'ta_so_ccan_gresik_wh', owner: 'telkom', scmtLocationId: 88795797 },
        ];
    }

    const baseUrl = getScmtApiBase();
    const settled = await Promise.all(
        endpoints.map(async (ep) => {
            const url = `${baseUrl}/product-detail-by-location-id/?type_location_id=3&parent_location_id=${ep.scmtLocationId}&product_id=ALL`;
            try {
                const res = await fetch(url, {
                    method: 'GET',
                    headers: buildScmtRequestHeaders(token),
                    cache: 'no-store',
                    signal: AbortSignal.timeout(12_000),
                });

                if (res.status === 401 || res.status === 403) {
                    return {
                        ok: false as const,
                        authRejected: true,
                        owner: ep.owner,
                        status: res.status,
                        addressName: ep.addressName,
                    };
                }

                if (!res.ok) {
                    return {
                        ok: false as const,
                        authRejected: false,
                        owner: ep.owner,
                        status: res.status,
                        addressName: ep.addressName,
                    };
                }

                const json = (await res.json()) as { body?: unknown; token?: unknown };
                const itemCount = Array.isArray(json.body) ? json.body.length : 0;
                return {
                    ok: true as const,
                    returnedToken: typeof json.token === 'string' ? json.token : null,
                    endpoint: {
                        addressName: ep.addressName,
                        owner: ep.owner,
                        scmtLocationId: ep.scmtLocationId,
                        itemCount,
                    },
                };
            } catch (err) {
                return {
                    ok: false as const,
                    authRejected: false,
                    owner: ep.owner,
                    status: 0,
                    addressName: ep.addressName,
                    networkError: err instanceof Error ? err.message : 'Koneksi gagal',
                };
            }
        })
    );

    const authFail = settled.find((item) => !item.ok && item.authRejected);
    if (authFail && !authFail.ok) {
        return {
            ok: false,
            authRejected: true,
            error: `Tokenx ditolak SCMT (HTTP ${authFail.status}) saat menguji akses gudang ${authFail.owner.toUpperCase()}. Ambil Tokenx terbaru yang memiliki hak akses TIF & CCAN.`,
        };
    }

    const otherFail = settled.find((item) => !item.ok);
    if (otherFail && !otherFail.ok) {
        const reason =
            otherFail.status > 0
                ? `HTTP ${otherFail.status}`
                : otherFail.networkError || 'Timeout / gangguan jaringan';
        return {
            ok: false,
            authRejected: false,
            error: `Gagal memverifikasi Tokenx ke API SCMT (${otherFail.owner.toUpperCase()}: ${reason}).`,
        };
    }

    const returnedTokens = settled.flatMap((item) =>
        item.ok && item.returnedToken ? [item.returnedToken] : []
    );
    const best = selectBestScmtToken(token, returnedTokens);

    return {
        ok: true,
        token: best.token,
        wasUpgraded: best.upgraded,
        metadata: best.metadata,
        probedEndpoints: settled.flatMap((item) => (item.ok ? [item.endpoint] : [])),
    };
}

/**
 * Mengambil token sliding terbaru (`json.token`) dari 1 endpoint SCMT yang ringan
 * lalu menyimpannya terenkripsi jika lebih baru atau tidak membawa batas `exp`.
 */
export async function rotateActiveScmtTokenFromApi(
    currentToken: string,
    reason: 'pre_sync_upgrade' | 'post_sync_slide'
): Promise<string> {
    const endpoints = await scmtSyncRepository.listActiveProbeEndpoints().catch(() => []);
    const locationId = endpoints[0]?.scmtLocationId ?? 95987176;
    const url = `${getScmtApiBase()}/product-detail-by-location-id/?type_location_id=3&parent_location_id=${locationId}&product_id=ALL`;

    try {
        const res = await fetch(url, {
            method: 'GET',
            headers: buildScmtRequestHeaders(currentToken),
            cache: 'no-store',
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return currentToken;

        const json = (await res.json()) as { token?: unknown };
        if (typeof json.token !== 'string' || !json.token.trim()) return currentToken;

        const best = selectBestScmtToken(currentToken, [json.token]);
        if (!best.upgraded) return currentToken;

        await scmtSyncRepository.rotateEncryptedToken({
            encryptedToken: encryptScmtToken(best.token),
            tokenIat: best.metadata.iat,
            tokenMeta: {
                ...buildScmtTokenMetaRecord(best.metadata),
                lastRotationReason: reason,
            },
        });
        actionLogger.info(
            `[SCMT-SYNC] Tokenx berhasil dirotasi (${reason}, exp=${best.metadata.exp ?? 'none'}, iat=${best.metadata.iat ?? 'unknown'})`
        );
        return best.token;
    } catch (err) {
        actionLogger.warn(
            `[SCMT-SYNC] Rotasi Tokenx (${reason}) dilewati:`,
            err instanceof Error ? err : { error: String(err) }
        );
        return currentToken;
    }
}

/**
 * Mengambil token aktif: prioritas utama token terenkripsi di DB, fallback ke ENV jika ada.
 */
export async function resolveActiveScmtToken(): Promise<{
    token: string | null;
    authStatus: 'ACTIVE' | 'AUTH_EXPIRED' | 'UNCONFIGURED';
    source: 'db' | 'env' | 'none';
}> {
    const stored = await scmtSyncRepository.getEncryptedToken();
    if (stored.encryptedToken) {
        try {
            const decrypted = decryptScmtToken(stored.encryptedToken);
            if (decrypted.trim()) {
                return {
                    token: decrypted.trim(),
                    authStatus: stored.authStatus,
                    source: 'db',
                };
            }
        } catch (err) {
            actionLogger.error(
                '[SCMT-SYNC] Gagal mendekripsi Tokenx tersimpan di DB',
                err instanceof Error ? err : new Error(String(err))
            );
            return { token: null, authStatus: 'AUTH_EXPIRED', source: 'none' };
        }
    }

    const envToken = process.env.SCMT_BEARER_TOKEN?.trim();
    if (envToken) {
        return { token: envToken, authStatus: 'ACTIVE', source: 'env' };
    }

    return { token: null, authStatus: stored.authStatus, source: 'none' };
}

export interface ScmtSyncExecutionResult {
    ok: boolean;
    skipped?: boolean;
    authExpired: boolean;
    mode: 'incremental' | 'full_enrich';
    warehouses: number;
    insertedSn: number;
    updatedSn: number;
    touchedSn: number;
    newLogItems: number;
    errorCode?: string;
    errorMessage?: string;
}

interface PythonResultPayload {
    ok?: boolean;
    auth_expired?: boolean;
    error_code?: string;
    error_message?: string;
    mode?: string;
    warehouses?: number;
    inserted_sn?: number;
    updated_sn?: number;
    touched_sn?: number;
    new_log_items?: number;
}

function parsePythonResultLine(stdout: string): PythonResultPayload | null {
    const lines = stdout.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]?.trim();
        if (line?.startsWith(RESULT_MARKER)) {
            const rawJson = line.slice(RESULT_MARKER.length);
            try {
                return JSON.parse(rawJson) as PythonResultPayload;
            } catch {
                return null;
            }
        }
    }
    return null;
}

/**
 * Menjalankan scripts/sync-scmt-nte.py (Extract -> Staging JSONB -> PostgreSQL SP ELT)
 * tanpa notifikasi Telegram.
 */
export async function executeScmtNteSync(options: {
    mode?: 'incremental' | 'full_enrich';
    action?: 'system' | 'manual';
    triggeredBy?: string;
    onProgress?: (message: string) => Promise<void> | void;
}): Promise<ScmtSyncExecutionResult> {
    const mode = options.mode ?? 'incremental';
    const action = options.action ?? 'system';
    const triggeredBy = options.triggeredBy || (action === 'system' ? 'system' : 'manual');

    // Circuit breaker: jika cron mendeteksi token sudah AUTH_EXPIRED, hentikan spam hit hingga token diperbarui via UI
    const { token, authStatus, source } = await resolveActiveScmtToken();
    if (action === 'system' && authStatus === 'AUTH_EXPIRED') {
        actionLogger.info(
            '[SCMT-SYNC] Jadwal otomatis dilewati: Tokenx berstatus AUTH_EXPIRED (menunggu pembaruan via UI).'
        );
        return {
            ok: false,
            skipped: true,
            authExpired: true,
            mode,
            warehouses: 0,
            insertedSn: 0,
            updatedSn: 0,
            touchedSn: 0,
            newLogItems: 0,
            errorCode: 'AUTH_EXPIRED',
            errorMessage: 'Menunggu pembaruan Tokenx SCMT dari UI.',
        };
    }

    if (!token) {
        const msg = 'Tokenx SCMT belum dikonfigurasi.';
        await scmtSyncRepository
            .recordSyncFailure({
                syncMode: mode,
                triggeredBy,
                errorCode: 'NO_TOKEN',
                errorMessage: msg,
            })
            .catch(() => {});
        await scraperLogRepository
            .insertLog({
                scraper_type: 'scmt_nte',
                action,
                resume_result: `Gagal (${mode}): ${msg}`,
            })
            .catch(() => {});
        return {
            ok: false,
            authExpired: true,
            mode,
            warehouses: 0,
            insertedSn: 0,
            updatedSn: 0,
            touchedSn: 0,
            newLogItems: 0,
            errorCode: 'NO_TOKEN',
            errorMessage: msg,
        };
    }

    if (!process.env.DATABASE_URL) {
        const msg = 'DATABASE_URL tidak tersedia pada lingkungan worker.';
        return {
            ok: false,
            authExpired: false,
            mode,
            warehouses: 0,
            insertedSn: 0,
            updatedSn: 0,
            touchedSn: 0,
            newLogItems: 0,
            errorCode: 'CONFIG_ERROR',
            errorMessage: msg,
        };
    }

    await scmtSyncRepository.markSyncRunning({ syncMode: mode, triggeredBy }).catch(() => {});

    let activeToken = token;
    if (source === 'db') {
        try {
            const currentMeta = parseScmtJwtMetadata(activeToken);
            if (currentMeta.exp !== null) {
                activeToken = await rotateActiveScmtTokenFromApi(activeToken, 'pre_sync_upgrade');
            }
        } catch {
            // Biarkan fallback ke eksekusi Python jika token lama tidak lolos pre-parse lokal
        }
    }

    await options.onProgress?.(
        `Menghubungi SCMT API (mode ${mode === 'full_enrich' ? 'Full Enrich' : 'Delta Incremental'})...`
    );

    const scriptPath = path.resolve(process.cwd(), 'scripts', 'sync-scmt-nte.py');
    const timeoutMs = mode === 'full_enrich' ? 1_200_000 : 180_000;
    const args = [
        scriptPath,
        '--mode',
        mode,
        '--action',
        action,
        '--triggered-by',
        triggeredBy,
        '--workers',
        '12',
    ];

    const execResult = await new Promise<{
        exitCode: number | null;
        stdout: string;
        stderr: string;
        timedOut: boolean;
    }>((resolve) => {
        const child = spawn('python3', args, {
            cwd: process.cwd(),
            env: {
                ...process.env,
                SCMT_BEARER_TOKEN: activeToken,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let reportedStage = false;

        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGTERM');
        }, timeoutMs);

        child.stdout.on('data', (chunk: Buffer) => {
            const text = chunk.toString('utf8');
            stdout += text;
            if (!reportedStage && text.includes('Sync scope:')) {
                reportedStage = true;
                void options.onProgress?.(
                    'Mengekstrak detail SN & memproses SP ELT di PostgreSQL...'
                );
            }
        });

        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
        });

        child.on('error', (err) => {
            clearTimeout(timer);
            resolve({ exitCode: 1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
        });

        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ exitCode: code, stdout, stderr, timedOut });
        });
    });

    const parsed = parsePythonResultLine(execResult.stdout);

    if (execResult.timedOut) {
        const msg = `Sinkronisasi SCMT timeout setelah ${Math.round(timeoutMs / 1000)} detik.`;
        await scmtSyncRepository
            .recordSyncFailure({
                syncMode: mode,
                triggeredBy,
                errorCode: 'TIMEOUT',
                errorMessage: msg,
            })
            .catch(() => {});
        await scraperLogRepository
            .insertLog({
                scraper_type: 'scmt_nte',
                action,
                resume_result: `Gagal (${mode}): ${msg}`,
            })
            .catch(() => {});
        return {
            ok: false,
            authExpired: false,
            mode,
            warehouses: 0,
            insertedSn: 0,
            updatedSn: 0,
            touchedSn: 0,
            newLogItems: 0,
            errorCode: 'TIMEOUT',
            errorMessage: msg,
        };
    }

    if (execResult.exitCode === 0 && parsed?.ok) {
        if (source === 'db') {
            await rotateActiveScmtTokenFromApi(activeToken, 'post_sync_slide');
        }

        const warehouses = Number(parsed.warehouses ?? 0);
        const insertedSn = Number(parsed.inserted_sn ?? 0);
        const updatedSn = Number(parsed.updated_sn ?? 0);
        const touchedSn = Number(parsed.touched_sn ?? 0);
        const newLogItems = Number(parsed.new_log_items ?? 0);
        const resume = `Sukses (${mode}, ${warehouses} WH): +${insertedSn} SN baru, ${updatedSn} diperbarui, ${touchedSn} tetap, +${newLogItems} log baru`;

        actionLogger.info(`[SCMT-SYNC] ${resume}`);
        await scraperLogRepository
            .insertLog({
                scraper_type: 'scmt_nte',
                action,
                resume_result: resume,
            })
            .catch((err) => {
                actionLogger.warn('[SCMT-SYNC] Gagal mencatat scraper_cronjob_log:', err);
            });

        return {
            ok: true,
            authExpired: false,
            mode,
            warehouses,
            insertedSn,
            updatedSn,
            touchedSn,
            newLogItems,
        };
    }

    const authExpired = execResult.exitCode === 2 || Boolean(parsed?.auth_expired);
    const errorCode = parsed?.error_code || (authExpired ? 'AUTH_EXPIRED' : 'SYNC_ERROR');
    const rawMsg =
        parsed?.error_message ||
        redactSecret(execResult.stderr.trim() || execResult.stdout.trim(), activeToken) ||
        `Sinkronisasi SCMT gagal (exit=${execResult.exitCode ?? 'unknown'}).`;
    const safeMsg = redactSecret(redactSecret(rawMsg, activeToken), token).slice(0, 500);

    actionLogger.error(`[SCMT-SYNC] Failed (${errorCode}): ${safeMsg}`);
    await scraperLogRepository
        .insertLog({
            scraper_type: 'scmt_nte',
            action,
            resume_result: `Gagal (${errorCode}, ${mode}): ${safeMsg.slice(0, 220)}`,
        })
        .catch(() => {});

    return {
        ok: false,
        authExpired,
        mode,
        warehouses: 0,
        insertedSn: 0,
        updatedSn: 0,
        touchedSn: 0,
        newLogItems: 0,
        errorCode,
        errorMessage: safeMsg,
    };
}
