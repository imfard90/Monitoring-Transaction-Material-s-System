import { kproLogger } from '@/lib/logger';
import { kproRepository } from '@/lib/repositories/kpro.repository';
import {
    checkWinSyncBridgeHealth,
    dispatchWinSyncJob,
    isWinSyncBridgeConfigured,
    WinSyncBridgeError,
} from '@/lib/workers/win-sync-bridge-client';
import {
    checkIntranetConnection,
    clearCachedCookies,
    getCachedKproCookiesSnapshot,
    loginAndGetCookies,
    saveCachedKproCookies,
} from './kpro-auth';
import { KPRO_CONFIG } from './kpro-config';
import { buildWitelDownloadUrl } from './kpro-downloader';
import type { KproCookie, KproWitelSyncResult } from './kpro-types';

interface WinKproTargetResult {
    witel: string;
    psbType: string;
    fileName: string;
    fileSize: number;
    totalRows: number;
    headers: string[];
    rawRecords: Record<string, string>[];
}

interface WinKproSyncData {
    targets: WinKproTargetResult[];
    updatedCookies?: Array<{
        name: string;
        value: string;
        domain?: string;
        path?: string;
    }>;
}

function mergeRefreshedCookies(
    original: KproCookie[],
    updates: WinKproSyncData['updatedCookies']
): KproCookie[] {
    if (!updates || updates.length === 0) return original;
    const byName = new Map(original.map((c) => [c.name, c]));
    for (const u of updates) {
        if (!u.name) continue;
        const prev = byName.get(u.name);
        byName.set(u.name, {
            name: u.name,
            value: u.value,
            domain: u.domain ?? prev?.domain ?? 'kpro.telkom.co.id',
            path: u.path ?? prev?.path ?? '/',
            expires: prev?.expires ?? -1,
            httpOnly: prev?.httpOnly ?? false,
            secure: prev?.secure ?? true,
            sameSite: prev?.sameSite ?? 'Lax',
        });
    }
    return Array.from(byName.values());
}

async function resolveCookiesForWindows(forceLogin: boolean): Promise<KproCookie[] | null> {
    if (!forceLogin) {
        const snap = await getCachedKproCookiesSnapshot();
        if (snap && snap.length > 0) {
            return snap;
        }
    }

    const canReachIntranetFromServer = await checkIntranetConnection(false);
    if (!canReachIntranetFromServer) {
        kproLogger.warn(
            '[WIN-SYNC][KPRO] Cookie K-PRO kosong di Redis dan server tidak memiliki akses intranet untuk Playwright OTP login.'
        );
        return null;
    }

    return loginAndGetCookies();
}

/**
 * Eksekusi sinkronisasi K-PRO lewat Windows Sync Hub (streaming HTML + multi-witel parallel <= 50% Free RAM).
 * Mengembalikan `null` jika Windows Hub tidak dikonfigurasi/offline/gagal agar caller otomatis failback ke server.
 */
export async function tryExecuteKproSyncViaWindows(params: {
    witels: string[];
    psbTypes: readonly ('CREATE' | 'PDA')[];
    startStr: string;
    endStr: string;
    forceLogin?: boolean;
}): Promise<{
    witelResults: KproWitelSyncResult[];
    totalCompworkUpserted: number;
} | null> {
    if (!isWinSyncBridgeConfigured()) {
        return null;
    }

    const health = await checkWinSyncBridgeHealth();
    if (!health.online) {
        kproLogger.warn(
            `[WIN-SYNC][KPRO] Windows Hub offline/tidak terjangkau (${health.error || 'unhealthy'}). Otomatis failback ke worker server.`
        );
        return null;
    }

    let cookies = await resolveCookiesForWindows(Boolean(params.forceLogin));
    if (!cookies || cookies.length === 0) {
        return null;
    }

    const targets = params.witels.flatMap((witel) =>
        params.psbTypes.map((psbType) => ({
            witel,
            psbType,
            url: buildWitelDownloadUrl(witel, psbType, params.startStr, params.endStr),
            fileName: `kpro_${witel.replace(/\+/g, '_')}_${psbType}_${params.startStr}.html`,
        }))
    );

    const runWin = (activeCookies: KproCookie[]) =>
        dispatchWinSyncJob<WinKproSyncData>({
            worker: 'kpro',
            task: 'sync',
            payload: {
                dashboardUrl: KPRO_CONFIG.urls.dashboard,
                dataBaseUrl: KPRO_CONFIG.urls.data,
                cookies: activeCookies.map((c) => ({
                    name: c.name,
                    value: c.value,
                    domain: c.domain,
                    path: c.path,
                })),
                targets,
                validateSession: true,
            },
        });

    let env: Awaited<ReturnType<typeof runWin>>;
    try {
        env = await runWin(cookies);
    } catch (err) {
        if (err instanceof WinSyncBridgeError && err.code === 'KPRO_SESSION_EXPIRED') {
            kproLogger.warn(
                '[WIN-SYNC][KPRO] Cookie K-PRO kedaluwarsa di Windows Hub; mencoba login OTP ulang dari server...'
            );
            await clearCachedCookies();
            const hasIntranet = await checkIntranetConnection(false);
            if (!hasIntranet) {
                return null;
            }
            try {
                cookies = await loginAndGetCookies();
                env = await runWin(cookies);
            } catch (retryErr) {
                kproLogger.warn(
                    `[WIN-SYNC][KPRO] Retry login/sync K-PRO gagal (${retryErr instanceof Error ? retryErr.message : String(retryErr)}). Failback ke worker existing.`
                );
                return null;
            }
        } else {
            kproLogger.warn(
                `[WIN-SYNC][KPRO] Sync via Windows Hub gagal (${err instanceof Error ? err.message : String(err)}). Otomatis failback ke worker existing.`
            );
            return null;
        }
    }

    const expectedKeys = new Set(targets.map((t) => `${t.witel}::${t.psbType}`));
    const receivedKeys = new Set(
        (env.data.targets ?? []).map((t) => `${t.witel}::${t.psbType}`)
    );
    const missingKeys = Array.from(expectedKeys).filter((key) => !receivedKeys.has(key));
    if (missingKeys.length > 0) {
        kproLogger.warn(
            `[WIN-SYNC][KPRO] Hasil Windows Hub tidak lengkap (${receivedKeys.size}/${expectedKeys.size}, hilang: ${missingKeys.join(', ')}). Otomatis failback ke worker existing.`
        );
        return null;
    }

    const refreshedCookies = mergeRefreshedCookies(cookies, env.data.updatedCookies);
    await saveCachedKproCookies(refreshedCookies);

    kproLogger.info(
        `[WIN-SYNC][KPRO] Download streaming + parsing selesai via Windows Hub (${env.metrics.itemsExtracted} rows, peakConcurrency=${env.metrics.concurrencyPeak}, duration=${env.metrics.durationMs}ms, rss=${env.metrics.peakRssMb.toFixed(1)}MB)`
    );

    // Proses ETL per witel identik dengan pipeline K-PRO existing
    const byWitel = new Map<string, WinKproTargetResult[]>();
    for (const witel of params.witels) {
        byWitel.set(witel, []);
    }
    for (const targetRes of env.data.targets ?? []) {
        const list = byWitel.get(targetRes.witel) ?? [];
        list.push(targetRes);
        byWitel.set(targetRes.witel, list);
    }

    const witelResults: KproWitelSyncResult[] = [];
    let totalCompworkUpserted = 0;

    for (const [witel, targetItems] of byWitel.entries()) {
        const witelStart = Date.now();
        let witelUpserted = 0;
        let witelRows = 0;
        let totalFileSize = 0;
        let lastJobId = 0;
        let lastFilePath = '';

        for (const item of targetItems) {
            let jobId = 0;
            try {
                jobId = await kproRepository.createImportJob(item.fileName, item.fileSize);
                lastJobId = jobId;
                lastFilePath = item.fileName;
                totalFileSize += item.fileSize;
                witelRows += item.totalRows;

                await kproRepository.insertRawStagingBatch(jobId, item.rawRecords, 1000);
                const spRes = await kproRepository.callProcessKproStaging(jobId);
                if (spRes.errorCount > 0) {
                    throw new Error(
                        `SP ETL mencatat ${spRes.errorCount} error untuk ${witel} (${item.psbType})`
                    );
                }
                witelUpserted += spRes.compworkUpserted;
            } catch (etlErr) {
                if (jobId > 0) {
                    try {
                        await kproRepository.updateImportJob(jobId, 'FAILED', { errorRows: 1 });
                    } catch {
                        // Best-effort job failure status update
                    }
                }
                kproLogger.error(
                    `[WIN-SYNC][KPRO] ETL gagal untuk ${witel} (${item.psbType}); memicu failback ke worker server: ${etlErr instanceof Error ? etlErr.message : String(etlErr)}`
                );
                return null;
            }
        }

        totalCompworkUpserted += witelUpserted;
        witelResults.push({
            witel,
            filePath: lastFilePath,
            fileSize: totalFileSize,
            jobId: lastJobId,
            totalRows: witelRows,
            compworkRows: witelUpserted,
            durationMs: Date.now() - witelStart,
        });
    }

    return { witelResults, totalCompworkUpserted };
}
