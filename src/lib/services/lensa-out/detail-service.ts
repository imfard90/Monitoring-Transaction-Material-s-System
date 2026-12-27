/**
 * Single Out Lensa reservation detail scraper.
 *
 * Resolves the Lensa credentials from the session NIK (falling back to any
 * configured account), scrapes the reservation detail, and upserts the header
 * plus its material rows.
 */
import crypto from 'node:crypto';
import { db } from '@/lib/db/db';
import { scrapeLensaDetails } from '@/lib/lensa-scraper/lensa-scraper';
import { actionLogger } from '@/lib/logger';
import { lensaEltRepository } from '@/lib/repositories/lensa-elt.repository';
import { scraperLogRepository } from '@/lib/repositories/scraper-log.repository';
import { executeWithLensaFallback, getWarehouseLensaCandidates } from '../lensa-credential-helper';
import type { ScrapedOutLensaDetailMaterial, ScrapedOutLensaDetailResult } from './types';

/**
 * Service untuk scraping single detail reservation Out Lensa
 */
export async function scrapeSingleOutLensaDetailService(
    reservationId: string,
    sessionNik?: string
): Promise<{
    success: boolean;
    data?: ScrapedOutLensaDetailResult;
    error?: string;
}> {
    try {
        const header = await db
            .selectFrom('inventory.out_lensa_ref_header')
            .selectAll()
            .where('reservation_id', '=', reservationId)
            .executeTakeFirst();

        // 2. Ambil kandidat kredensial Lensa (PIC 1 -> fallback PIC 2 -> user -> system)
        const candidates = await getWarehouseLensaCandidates({
            warehouseName: header?.nama_gudang,
            sessionNik,
        });

        if (candidates.length === 0) {
            return {
                success: false,
                error: 'Kredensial akun Lensa tidak ditemukan. Pastikan ada akun Lensa yang terhubung.',
            };
        }

        const headerId = header ? header.id : '0';

        actionLogger.info(
            `[Out-Lensa-Detail-Manual] Scraping detail for reservation_id=${reservationId}...`
        );
        const scrapeResults = await executeWithLensaFallback(
            candidates,
            async (creds) => {
                return scrapeLensaDetails(
                    [{ id: Number(headerId) || 0, reservation_id: reservationId }],
                    creds.username,
                    creds.password,
                    1
                );
            },
            'Out-Lensa-Detail-Manual'
        );

        const detailItem = scrapeResults[0];
        const rawMaterials = detailItem?.materials || [];
        const scrapedMitra = detailItem?.mitra || null;

        // Ingest ke staging dan proses via Database-Centric ELT (Opsi A)
        const singlePayload = [
            {
                reservation_id: reservationId,
                tgl_entry: header?.tgl_entry || new Date().toISOString(),
                formatted_date: header?.formatted_date
                    ? new Date(header.formatted_date).toISOString().slice(0, 10)
                    : new Date().toISOString().slice(0, 10),
                nama_gudang: header?.nama_gudang || null,
                mitra: scrapedMitra || header?.mitra || null,
                gi_number: header?.gi_number || null,
                project_id: header?.project_id || null,
                nik_pemakai: header?.nik_pemakai || null,
                reservation_id_sap: header?.reservation_id_sap || null,
                items: rawMaterials,
            },
        ];

        const batchId = crypto.randomUUID();
        await lensaEltRepository.insertOutLensaStagingBatch(batchId, singlePayload, 'manual');
        const { errorCount } = await lensaEltRepository.processOutLensaStaging(batchId);
        if (errorCount > 0) {
            throw new Error(
                `SP ELT Out Lensa gagal memproses detail ${reservationId} (errorCount=${errorCount})`
            );
        }
        await lensaEltRepository.refreshLensaMaterializedViewsSafe();

        // Ambil data terbaru dari database
        const updatedHeader = await db
            .selectFrom('inventory.out_lensa_ref_header')
            .selectAll()
            .where('reservation_id', '=', reservationId)
            .executeTakeFirst();

        const savedItems = updatedHeader
            ? await db
                  .selectFrom('inventory.out_lensa_ref_list')
                  .selectAll()
                  .where('header_id', '=', updatedHeader.id)
                  .execute()
            : [];

        const mappedMaterials: ScrapedOutLensaDetailMaterial[] = savedItems.map((item) => ({
            material_id: item.material_id,
            material_desc: item.material_desc,
            qty_approve: item.qty_approve == null ? null : String(item.qty_approve),
        }));

        // Catat ke inventory.scraper_cronjob_log
        const resume =
            mappedMaterials.length > 0
                ? `Sukses menarik ${mappedMaterials.length} material untuk Reservasi ${reservationId}`
                : `Selesai: Tidak ada material ditemukan untuk Reservasi ${reservationId}`;

        await scraperLogRepository
            .insertLog({
                scraper_type: 'out_lensa',
                action: 'manual',
                resume_result: `Detail Manual: ${resume}`,
            })
            .catch((err) => {
                actionLogger.warn('[Out-Lensa] Gagal mencatat log scraper_cronjob_log:', err);
            });

        return {
            success: true,
            data: {
                reservation_id: reservationId,
                gi_number: updatedHeader?.gi_number ?? header?.gi_number ?? null,
                nama_gudang: updatedHeader?.nama_gudang ?? header?.nama_gudang ?? null,
                mitra: updatedHeader?.mitra ?? scrapedMitra ?? header?.mitra ?? null,
                materials: mappedMaterials,
            },
        };
    } catch (error: unknown) {
        actionLogger.error(
            'scrapeSingleOutLensaDetailService error:',
            error instanceof Error ? error : new Error(String(error))
        );
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Terjadi kesalahan sistem',
        };
    }
}
