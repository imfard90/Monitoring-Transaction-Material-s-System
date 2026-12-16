import { sql } from 'kysely';
import { db } from '@/lib/db/db';
import { actionLogger } from '@/lib/logger';
import { createInventoryRepository } from '@/lib/repositories';

export interface RejectedWOPemakaianParams {
    pemakaianId: string;
    woNumber?: string | null;
    reason?: string;
    actor?: string;
}

export interface RollbackResult {
    pemakaianId: string;
    woNumber?: string | null;
    rolledBack: boolean;
    reason?: string;
}

const NUMERIC_PEMAKAIAN_ID_RE = /^\d+$/;

function buildWoLensaHeaderLookupCondition(pemakaianId: string) {
    return NUMERIC_PEMAKAIAN_ID_RE.test(pemakaianId)
        ? sql<boolean>`pemakaian_id = ${pemakaianId}::bigint`
        : sql<boolean>`CAST(pemakaian_id AS VARCHAR) = ${pemakaianId}`;
}

async function executeRollbackForPemakaian(params: {
    cleanPemakaianId: string;
    effectiveWoNumber: string;
    notes: string;
    actor: string;
}): Promise<RollbackResult> {
    const invRepo = createInventoryRepository(db);
    await invRepo.rollbackReconciledWOLensa(params.cleanPemakaianId, params.notes, params.actor);

    actionLogger.info(
        `[WO-Reject-Rollback] Berhasil rollback WO REJECTED untuk Pemakaian ID ${params.cleanPemakaianId} (${params.effectiveWoNumber}). Intech dikembalikan dan data lokal dibersihkan.`
    );

    return {
        pemakaianId: params.cleanPemakaianId,
        woNumber: params.effectiveWoNumber,
        rolledBack: true,
    };
}

/**
 * Memproses pemulihan (rollback) pemakaian WO Lensa yang berstatus REJECTED.
 * Jika pemakaian_id sempat direkon di MTMS, Intech teknisi akan dikembalikan via
 * inventory.sp_rollback_rekon_lensa_by_pemakaian dan data lokal dihapus bersih.
 */
export async function handleRejectedWOPemakaian(
    params: RejectedWOPemakaianParams
): Promise<RollbackResult> {
    const cleanPemakaianId = params.pemakaianId.trim();
    if (!cleanPemakaianId) {
        return {
            pemakaianId: params.pemakaianId,
            woNumber: params.woNumber,
            rolledBack: false,
            reason: 'Pemakaian ID kosong',
        };
    }

    try {
        // Cek apakah pemakaian_id tercatat di wo_lensa_header atau rekon_used_header
        const [existingWo, existingRekon] = await Promise.all([
            NUMERIC_PEMAKAIAN_ID_RE.test(cleanPemakaianId)
                ? db
                      .selectFrom('inventory.wo_lensa_header')
                      .select(['id', 'wo_number', 'nama_gudang'])
                      .where(buildWoLensaHeaderLookupCondition(cleanPemakaianId))
                      .executeTakeFirst()
                : Promise.resolve(undefined),
            db
                .selectFrom('inventory.rekon_used_header')
                .select(['id', 'wo_number', 'nik_teknisi', 'name_gudang'])
                .where(sql<boolean>`TRIM(id_pemakaian) = ${cleanPemakaianId}`)
                .executeTakeFirst(),
        ]);

        if (!existingWo && !existingRekon) {
            // Data tidak ada di database lokal MTMS, tidak perlu di-rollback
            return {
                pemakaianId: cleanPemakaianId,
                woNumber: params.woNumber || null,
                rolledBack: false,
                reason: 'Data tidak ditemukan di database MTMS',
            };
        }

        const effectiveWoNumber =
            params.woNumber || existingWo?.wo_number || existingRekon?.wo_number || 'UNKNOWN_WO';
        const notes =
            params.reason ||
            `Rollback: WO berstatus REJECTED di Lensa (${effectiveWoNumber}, Pemakaian: ${cleanPemakaianId})`;
        const actor = params.actor || 'system';

        return await executeRollbackForPemakaian({
            cleanPemakaianId,
            effectiveWoNumber,
            notes,
            actor,
        });
    } catch (error) {
        actionLogger.error(
            `[WO-Reject-Rollback] Gagal memproses rollback pemakaian ID ${cleanPemakaianId}:`,
            error instanceof Error ? error : new Error(String(error))
        );
        throw error;
    }
}

/**
 * Batch processor untuk memproses daftar pemakaian WO Lensa berstatus REJECTED
 * yang dideteksi oleh scraper.
 *
 * Melakukan pre-check batch (maksimal 2 query) agar item REJECTED historis yang
 * tidak ada di database MTMS tidak memicu N+1 query per item.
 */
export async function processRejectedWOLensaItems(
    items: Array<{ pemakaian_id: string; wo_number?: string | null }>,
    actor = 'scraper'
): Promise<RollbackResult[]> {
    if (!items || items.length === 0) return [];

    // Deduplikasi items berdasarkan pemakaian_id untuk mencegah panggilan database berulang
    const uniqueItems = Array.from(
        new Map(
            items
                .map((item) => [String(item.pemakaian_id ?? '').trim(), item] as const)
                .filter(([pId]) => pId !== '' && pId !== 'undefined')
        ).values()
    );
    if (uniqueItems.length === 0) return [];

    const allIds = uniqueItems.map((item) => String(item.pemakaian_id ?? '').trim());
    const numericIds = allIds.filter((id) => NUMERIC_PEMAKAIAN_ID_RE.test(id));

    const [existingWoRows, existingRekonRows] = await Promise.all([
        numericIds.length > 0
            ? db
                  .selectFrom('inventory.wo_lensa_header')
                  .select(['pemakaian_id', 'wo_number'])
                  .where(sql<boolean>`pemakaian_id = ANY(${numericIds}::bigint[])`)
                  .execute()
            : Promise.resolve([]),
        db
            .selectFrom('inventory.rekon_used_header')
            .select(['id_pemakaian', 'wo_number'])
            .where(sql<boolean>`TRIM(id_pemakaian) = ANY(${allIds}::text[])`)
            .execute(),
    ]);

    const woByPemakaianId = new Map<string, string | null>();
    for (const row of existingWoRows) {
        const key = String(row.pemakaian_id ?? '').trim();
        if (key) woByPemakaianId.set(key, row.wo_number ?? null);
    }

    const rekonByPemakaianId = new Map<string, string | null>();
    for (const row of existingRekonRows) {
        const key = String(row.id_pemakaian ?? '').trim();
        if (key) rekonByPemakaianId.set(key, row.wo_number ?? null);
    }

    const results: RollbackResult[] = [];
    for (const item of uniqueItems) {
        const pId = String(item.pemakaian_id ?? '').trim();
        const existingWoNumber = woByPemakaianId.get(pId);
        const existingRekonWoNumber = rekonByPemakaianId.get(pId);

        if (!woByPemakaianId.has(pId) && !rekonByPemakaianId.has(pId)) {
            results.push({
                pemakaianId: pId,
                woNumber: item.wo_number || null,
                rolledBack: false,
                reason: 'Data tidak ditemukan di database MTMS',
            });
            continue;
        }

        const effectiveWoNumber =
            item.wo_number || existingWoNumber || existingRekonWoNumber || 'UNKNOWN_WO';
        const notes = `Auto-Sync Scraper: WO berstatus REJECTED di Lensa (${item.wo_number || effectiveWoNumber})`;

        try {
            const res = await executeRollbackForPemakaian({
                cleanPemakaianId: pId,
                effectiveWoNumber,
                notes,
                actor,
            });
            results.push(res);
        } catch (error) {
            actionLogger.error(
                `[WO-Reject-Rollback] Gagal memproses rollback pemakaian ID ${pId}:`,
                error instanceof Error ? error : new Error(String(error))
            );
            results.push({
                pemakaianId: pId,
                woNumber: item.wo_number,
                rolledBack: false,
                reason: 'Error during execution',
            });
        }
    }

    return results;
}
