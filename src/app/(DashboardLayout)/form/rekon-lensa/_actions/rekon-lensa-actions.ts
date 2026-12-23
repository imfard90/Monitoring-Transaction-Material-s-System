'use server';

import { sql } from 'kysely';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getSessionNik, getSessionUser } from '@/lib/auth-server';
import { db } from '@/lib/db/db';
import { actionLogger } from '@/lib/logger';
import { createInventoryRepository } from '@/lib/repositories';
import { checkAndStoreIdempotency } from '@/lib/security/idempotency';

export async function getTechniciansWithIntechSaps() {
    try {
        const { isStaff, warehouseIds } = await getSessionUser();

        let query = db
            .selectFrom('inventory.sap_out_header as soh')
            .innerJoin('hr.technicians as t', 't.nik', 'soh.nik_teknisi')
            .innerJoin('inventory.sap_out_items as soi', 'soi.header_id', 'soh.id')
            .select([
                't.nik',
                sql<string>`CASE WHEN t.is_active = false THEN CONCAT(t.name, ' [NONAKTIF]') ELSE t.name END`.as(
                    'nama_teknisi'
                ),
                't.is_active',
            ])
            .where('soh.end_status', '=', 'intech')
            .where(sql`soi.qty_req - COALESCE(soi.qty_used, 0)`, '>', 0)
            .groupBy(['t.nik', 't.name', 't.is_active'])
            .orderBy('t.name', 'asc');

        if (isStaff) {
            if (warehouseIds.length === 0) {
                return { success: true, data: [] };
            }
            query = query.where(sql<boolean>`${sql.ref('t.wh_id')} = ANY(${warehouseIds}::int[])`);
        }

        const saps = await query.execute();

        return { success: true, data: saps };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to fetch technicians:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
}

export async function getTechnicianMaterials(nik: string) {
    try {
        const { isStaff, warehouseIds } = await getSessionUser();

        const query = db
            .selectFrom('inventory.sap_out_header as soh')
            .innerJoin('inventory.sap_out_items as soi', 'soi.header_id', 'soh.id')
            .innerJoin('inventory.materials as m', 'm.id', 'soi.designator_id')
            .leftJoin('inventory.mas_wh as wh', 'wh.id', 'soh.warehouse_id')
            .select([
                'soh.id as sap_out_id',
                'soh.id_trx',
                'soh.sap_number',
                'soh.request_time',
                'soh.name_sa',
                'wh.name as name_wh',
                'm.code as material_code',
                'm.description',
                'm.id as designator_id',
                'soi.id as sap_out_item_id',
                'soi.qty_req',
                'soi.qty_used',
            ])
            .where('soh.nik_teknisi', '=', nik)
            .where('soh.end_status', '=', 'intech')
            .where(sql`soi.qty_req - COALESCE(soi.qty_used, 0)`, '>', 0)
            .orderBy('soh.request_time', 'asc'); // FIFO: oldest request first

        if (isStaff) {
            if (warehouseIds.length === 0) {
                return { success: true, data: [] };
            }
            const tech = await db
                .selectFrom('hr.technicians')
                .select('wh_id')
                .where('nik', '=', nik)
                .executeTakeFirst();
            if (!tech?.wh_id || !warehouseIds.includes(tech.wh_id)) {
                return { success: true, data: [] };
            }
        }

        const materials = await query.execute();

        return { success: true, data: materials };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to fetch technician materials:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
}

export async function getWOLensa(nik: string) {
    try {
        const { isStaff, warehouseIds } = await getSessionUser();
        if (isStaff) {
            if (warehouseIds.length === 0) {
                return { success: true, data: [] };
            }
            const tech = await db
                .selectFrom('hr.technicians')
                .select('wh_id')
                .where('nik', '=', nik)
                .executeTakeFirst();
            if (!tech?.wh_id || !warehouseIds.includes(tech.wh_id)) {
                return { success: true, data: [] };
            }
        }
        // Get WO Lensa that haven't been reconciled yet
        const wos = await db
            .selectFrom('inventory.wo_lensa_header as h')
            .select([
                'h.id',
                'h.pemakaian_id',
                'h.wo_number',
                'h.type as wo_type',
                'h.nik_pemakai',
                'h.tanggal_update',
            ])
            .where('h.nik_pemakai', '=', nik)
            .where('h.wo_number', 'is not', null)
            .where('h.rekon_check', '=', false)
            .where(
                sql<boolean>`NOT EXISTS (
                    SELECT 1
                    FROM inventory.rekon_used_header ruh
                    WHERE ruh.id_pemakaian = h.pemakaian_id::text
                       OR ruh.wo_number = h.wo_number
                )`
            )
            .where('h.wo_number', 'not in', (eb) =>
                eb
                    .selectFrom('inventory.transaction_used_header')
                    .select('wo_number')
                    .where('wo_number', 'is not', null)
            )
            .orderBy('h.tanggal_update', 'desc')
            .execute();

        if (wos.length === 0) {
            return { success: true, data: [] };
        }

        const headerIds = wos.map((w) => w.id);

        const items = await db
            .selectFrom('inventory.wo_lensa_list as l')
            .select(['l.header_id', 'l.material_id', 'l.material_desc', 'l.qty_pemakaian', 'l.uom'])
            .where(sql<boolean>`${sql.ref('l.header_id')} = ANY(${headerIds}::bigint[])`)
            .execute();

        const data = wos.map((wo) => ({
            ...wo,
            items: items.filter((item) => item.header_id === wo.id),
        }));

        return { success: true, data };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to fetch WO Lensa:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
}

const rekonLensaItemSchema = z.object({
    sap_out_id: z.string().trim().min(1),
    sap_number: z.string().trim().nullable(),
    name_sa: z.string().trim().min(1),
    name_wh: z.string().trim().nullable(),
    designator_id: z.number().int().positive(),
    sap_out_item_id: z.string().trim().min(1),
    qty: z.number().positive(),
    wo_type: z.string().trim().min(1),
    wo_number: z.string().trim().min(1),
    pemakaian_id: z.string().trim().min(1),
    notes: z.string().trim(),
});

const submitRekonLensaSchema = z.object({
    nik: z.string().trim().min(1),
    items: z.array(rekonLensaItemSchema).min(1),
    idemKey: z.string().trim().min(1),
});

export type RekonLensaItemPayload = z.infer<typeof rekonLensaItemSchema>;

export async function submitRekonLensa(
    nik: string,
    items: RekonLensaItemPayload[],
    idemKey: string
) {
    if (!idemKey) return { success: false, error: 'Security constraint: Idempotency key required' };

    const parsed = submitRekonLensaSchema.safeParse({ nik, items, idemKey });
    if (!parsed.success) {
        return { success: false, error: `Invalid input data: ${parsed.error.issues[0].message}` };
    }

    try {
        const { isStaff, warehouseIds } = await getSessionUser();
        if (isStaff) {
            if (warehouseIds.length === 0) {
                return {
                    success: false,
                    error: 'Akses ditolak: Anda tidak memiliki akses ke gudang manapun',
                };
            }
            const tech = await db
                .selectFrom('hr.technicians')
                .select('wh_id')
                .where('nik', '=', parsed.data.nik)
                .executeTakeFirst();
            if (!tech?.wh_id || !warehouseIds.includes(tech.wh_id)) {
                return {
                    success: false,
                    error: 'Akses ditolak: Teknisi bukan terdaftar di gudang wewenang Anda',
                };
            }
            const sapOutIds = Array.from(
                new Set(parsed.data.items.map((item) => String(item.sap_out_id)))
            );
            const validHeaders = await db
                .selectFrom('inventory.sap_out_header')
                .select('id')
                .where(sql<boolean>`${sql.ref('id')} = ANY(${sapOutIds}::bigint[])`)
                .where('nik_teknisi', '=', parsed.data.nik)
                .execute();
            if (validHeaders.length !== sapOutIds.length) {
                return {
                    success: false,
                    error: 'Akses ditolak: Sebagian transaksi bukan milik teknisi ini',
                };
            }
        }

        const { isDuplicate, result: _result } = await checkAndStoreIdempotency(
            idemKey,
            { nik, items },
            async (data) => {
                const woNumbers = Array.from(
                    new Set(data.items.map((item) => item.wo_number.trim()))
                )
                    .filter(Boolean)
                    .sort();
                const pemakaianIds = Array.from(
                    new Set(data.items.map((item) => item.pemakaian_id.trim()))
                )
                    .filter(Boolean)
                    .sort();

                const createdBy = await getSessionNik();

                await db.transaction().execute(async (trx) => {
                    // Serialize concurrent submissions for the same pemakaian_id or wo_number
                    for (const pemId of pemakaianIds) {
                        await sql`SELECT pg_advisory_xact_lock(hashtext(${`rekon_lensa_pem:${pemId}`}))`.execute(
                            trx
                        );
                    }
                    for (const woNum of woNumbers) {
                        await sql`SELECT pg_advisory_xact_lock(hashtext(${`rekon_wo:${woNum}`}))`.execute(
                            trx
                        );
                    }

                    // Validate uniqueness in inventory.rekon_used_header (id_pemakaian & wo_number)
                    if (pemakaianIds.length > 0 || woNumbers.length > 0) {
                        const existingRekon = await trx
                            .selectFrom('inventory.rekon_used_header')
                            .select(['id_pemakaian', 'wo_number'])
                            .where((eb) => {
                                const conds = [];
                                if (pemakaianIds.length > 0) {
                                    conds.push(
                                        sql<boolean>`${sql.ref('id_pemakaian')} = ANY(${pemakaianIds}::text[])`
                                    );
                                }
                                if (woNumbers.length > 0) {
                                    conds.push(
                                        sql<boolean>`${sql.ref('wo_number')} = ANY(${woNumbers}::text[])`
                                    );
                                }
                                return eb.or(conds);
                            })
                            .execute();

                        if (existingRekon.length > 0) {
                            const dupList = existingRekon
                                .map((r) => r.wo_number || r.id_pemakaian)
                                .join(', ');
                            throw new Error(
                                `WO / Pemakaian ID berikut sudah pernah direkon di Rekon Lensa: ${dupList}`
                            );
                        }
                    }

                    // Validate WO number uniqueness in inventory.transaction_used_header (Rekon Intech)
                    if (woNumbers.length > 0) {
                        const existingWos = await trx
                            .selectFrom('inventory.transaction_used_header')
                            .select('wo_number')
                            .where(
                                sql<boolean>`${sql.ref('wo_number')} = ANY(${woNumbers}::text[])`
                            )
                            .execute();

                        if (existingWos.length > 0) {
                            const duplicateWos = existingWos.map((w) => w.wo_number).join(', ');
                            throw new Error(
                                `WO Number berikut sudah pernah digunakan: ${duplicateWos}`
                            );
                        }
                    }

                    const now = new Date();
                    const yymm = `${now.getFullYear().toString().slice(2)}${(now.getMonth() + 1).toString().padStart(2, '0')}`;

                    // Group by WO to generate one ID per WO
                    const woGroups: Record<string, RekonLensaItemPayload[]> = {};
                    for (const item of data.items) {
                        if (!woGroups[item.wo_number]) woGroups[item.wo_number] = [];
                        woGroups[item.wo_number].push(item);
                    }

                    for (const woNumber in woGroups) {
                        const woItems = woGroups[woNumber];
                        const pemakaianId = woItems[0].pemakaian_id;

                        const repo = createInventoryRepository(trx);
                        const sequence = await repo.generateTrxUsedLensaSeq();
                        const generatedIdTrx = `TRX-USED-LENSA-${data.nik}-${pemakaianId}-${yymm}${sequence}`;

                        const first = woItems[0];

                        // Wait, the SP expects designator_id as VARCHAR (code). Let's fetch codes first.
                        const designatorIds = Array.from(
                            new Set(woItems.map((i) => i.designator_id))
                        );
                        const materials = await trx
                            .selectFrom('inventory.materials')
                            .select(['id', 'code'])
                            .where(sql<boolean>`${sql.ref('id')} = ANY(${designatorIds}::int[])`)
                            .execute();

                        const codeMap = new Map(materials.map((m) => [m.id, m.code]));

                        await repo.recordRekonLensa({
                            idTrx: generatedIdTrx,
                            idPemakaian: pemakaianId,
                            woNumber: first.wo_number,
                            woType: first.wo_type === 'provisioning' ? 'psb' : first.wo_type,
                            nikTeknisi: data.nik,
                            nameGudang: first.name_wh || '',
                            nameSa: first.name_sa,
                            notes: first.notes || null,
                            createdBy,
                            materials: woItems.map((item) => ({
                                out_sap: item.sap_number ?? '',
                                designator_id: String(codeMap.get(item.designator_id)),
                                qty: item.qty,
                                unit_price: 0,
                            })),
                        });

                        // Flag: mark this WO as reconciled in wo_lensa_header via repository (dual-match)
                        await repo.markWoLensaReconciled(pemakaianId, first.wo_number);
                    }
                });

                return true;
            }
        );

        if (isDuplicate) {
            return { success: false, error: 'Transaksi ganda terdeteksi. Silakan tunggu.' };
        }

        revalidatePath('/form/rekon-lensa');
        revalidatePath('/apps/hasil-rekon');
        revalidatePath('/apps/out-material');
        revalidatePath('/stock-intech');
        revalidatePath('/reference/wo-lensa-ref');
        revalidatePath('/form/rekon-intech');
        revalidatePath('/');
        return { success: true };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to submit Rekon Lensa:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, error: error instanceof Error ? error.message : 'Unknown error' };
    }
}
