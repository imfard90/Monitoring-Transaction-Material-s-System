'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-server';
import { invalidateLiveStockCache, invalidateNotificationCache } from '@/lib/cache/lru-cache';
import { db } from '@/lib/db/db';
import { actionLogger } from '@/lib/logger';
import {
    canAccessInOutTagHeaderScope,
    canAccessWarehouse,
    canCancelInOutTag,
    canCreateInOutTag,
    canPerformInOutTagUpdate,
    canUpdateInOutTag,
    hasPermission,
    resolveWarehouseScope,
} from '@/lib/policies';
import { inventoryRepository } from '@/lib/repositories';
import { checkAndStoreIdempotency } from '@/lib/security/idempotency';
import { rateLimit } from '@/lib/security/rate-limit';

const createTagSchema = z
    .object({
        fromWhId: z.number().int().positive(),
        toWhId: z.number().int().positive(),
        requestId: z.string().trim().optional().nullable(),
        vendorName: z.string().trim().optional().nullable(),
        cost: z.number().nonnegative(),
        items: z
            .array(
                z.object({
                    designator_id: z.number().int().positive(),
                    qty: z.number().int().positive(),
                })
            )
            .min(1),
        idemKey: z.string().trim().min(1),
    })
    .refine((data) => data.fromWhId !== data.toWhId, {
        message: 'From WH and To WH cannot be the same',
        path: ['toWhId'],
    });

const updateTagSchema = z
    .object({
        headerId: z.number().int().positive(),
        actionType: z.enum(['request', 'send', 'accept']),
        actionId: z.string().trim().min(1),
        items: z
            .array(
                z.object({
                    designator_id: z.number().int().positive(),
                    qty: z.number().int().nonnegative(),
                })
            )
            .min(1),
        idemKey: z.string().trim().min(1),
    })
    .superRefine((data, context) => {
        data.items.forEach((item, index) => {
            if (data.actionType !== 'accept' && item.qty === 0) {
                context.addIssue({
                    code: 'custom',
                    message: 'Qty harus lebih dari 0 untuk request/send',
                    path: ['items', index, 'qty'],
                });
            }
        });

        if (data.actionType === 'accept' && !data.items.some((item) => item.qty > 0)) {
            context.addIssue({
                code: 'custom',
                message: 'Minimal 1 item harus memiliki qty > 0',
                path: ['items'],
            });
        }
    });

const acceptReturnTagSchema = z.object({
    headerId: z.number().int().positive(),
    acceptId: z.string().trim().min(1),
    idemKey: z.string().trim().min(1),
});

const cancelTagSchema = z.object({
    headerId: z.number().int().positive(),
    notes: z
        .string()
        .trim()
        .min(5, 'Alasan pembatalan minimal 5 karakter untuk keperluan audit trail'),
    type: z.enum(['inout', 'return']).optional(),
});

export async function createTag(payload: {
    fromWhId: number;
    toWhId: number;
    requestId: string;
    vendorName: string;
    cost: number;
    items: Array<{ designator_id: number; qty: number }>;
    idemKey: string;
}) {
    if (!payload.idemKey)
        return { success: false, error: 'Security constraint: Idempotency key required' };

    const parsed = createTagSchema.safeParse(payload);
    if (!parsed.success) {
        return { success: false, error: `Invalid input data: ${parsed.error.issues[0].message}` };
    }

    try {
        const user = await getSessionUser();
        if (!canCreateInOutTag(user)) {
            return {
                success: false,
                error: 'Akses ditolak: Anda tidak memiliki izin untuk membuat InOut Tag.',
            };
        }

        if (!canAccessInOutTagHeaderScope(user, payload.fromWhId, payload.toWhId)) {
            return {
                success: false,
                error: 'Akses ditolak: Anda tidak memiliki akses ke gudang asal maupun gudang tujuan.',
            };
        }

        const { isDuplicate, result } = await checkAndStoreIdempotency(
            payload.idemKey,
            payload,
            async (data) => {
                const res = await inventoryRepository.createInOutTag({
                    fromWhId: data.fromWhId ?? null,
                    toWhId: data.toWhId ?? null,
                    requestId: data.requestId || null,
                    vendorName: data.vendorName || null,
                    cost: data.cost,
                    items: data.items,
                    createdBy: user.nik,
                });

                return res;
            }
        );

        if (isDuplicate)
            return { success: false, error: 'Transaksi ganda terdeteksi. Silakan tunggu.' };

        invalidateLiveStockCache();
        invalidateNotificationCache();
        return { success: true, id_trx: result };
    } catch (error: unknown) {
        actionLogger.error(
            'Error creating tag:',
            error instanceof Error ? error : new Error(String(error))
        );

        if (
            error instanceof Error &&
            'code' in error &&
            (error as { code: string }).code === '23505'
        ) {
            return {
                success: false,
                error: 'ID (Request/Send/Accept) sudah pernah digunakan di transaksi lain.',
            };
        }

        return { success: false, error: 'Failed to create tag.' };
    }
}

export async function updateTag(payload: {
    headerId: number;
    actionType: 'request' | 'send' | 'accept';
    actionId: string;
    items: { designator_id: number; qty: number }[];
    idemKey: string;
}) {
    if (!payload.idemKey)
        return { success: false, error: 'Security constraint: Idempotency key required' };

    const parsed = updateTagSchema.safeParse(payload);
    if (!parsed.success) {
        return { success: false, error: `Invalid input data: ${parsed.error.issues[0].message}` };
    }

    try {
        // ── Authorization: enforce RBAC permission and warehouse/PIC SBAC rules ──
        const user = await getSessionUser();
        if (!canPerformInOutTagUpdate(user)) {
            return {
                success: false,
                error: 'Akses ditolak: Anda tidak memiliki izin untuk memperbarui InOut Tag.',
            };
        }

        if (user.isStaff && payload.actionType === 'request') {
            return {
                success: false,
                error: 'Akses ditolak: Staff tidak dapat melakukan Request ID.',
            };
        }

        const scope = resolveWarehouseScope(user);
        if (scope.kind === 'none') {
            return {
                success: false,
                error: 'Akses ditolak: Anda tidak memiliki cakupan gudang untuk memperbarui transaksi ini.',
            };
        }

        if (user.isStaff || scope.kind === 'scoped') {
            const header = await db
                .selectFrom('inventory.inout_tag_header as h')
                .leftJoin('inventory.mas_wh as wh_from', 'wh_from.id', 'h.from_wh_id')
                .leftJoin('inventory.mas_wh as wh_to', 'wh_to.id', 'h.to_wh_id')
                .select([
                    'h.from_wh_id',
                    'h.to_wh_id',
                    'wh_from.pic_1 as from_pic_1',
                    'wh_from.pic_2 as from_pic_2',
                    'wh_to.pic_1 as to_pic_1',
                    'wh_to.pic_2 as to_pic_2',
                ])
                .where('h.id', '=', String(payload.headerId))
                .executeTakeFirst();

            if (!header) {
                return { success: false, error: 'Transaksi tidak ditemukan.' };
            }

            if (user.isStaff && !canUpdateInOutTag(user, header, payload.actionType)) {
                const denialMessage =
                    payload.actionType === 'send'
                        ? 'Akses ditolak: hanya PIC gudang pengirim yang dapat mengisi Send ID.'
                        : 'Akses ditolak: hanya PIC gudang penerima yang dapat mengisi Accept ID.';
                return { success: false, error: denialMessage };
            }

            if (
                !user.isStaff &&
                !canAccessInOutTagHeaderScope(user, header.from_wh_id, header.to_wh_id)
            ) {
                return {
                    success: false,
                    error: 'Akses ditolak: Transaksi berada di luar cakupan wilayah Anda.',
                };
            }
        }

        const { isDuplicate } = await checkAndStoreIdempotency(
            payload.idemKey,
            payload,
            async (data) => {
                await inventoryRepository.updateInOutTag({
                    headerId: Number(data.headerId),
                    actionType: data.actionType,
                    actionId: data.actionId,
                    items: data.items,
                    userNik: user.nik,
                });

                return true;
            }
        );

        if (isDuplicate)
            return { success: false, error: 'Transaksi ganda terdeteksi. Silakan tunggu.' };

        revalidatePath('/apps/inout-tag');
        revalidatePath('/stock-inventory');
        revalidatePath('/stock-intech');
        invalidateLiveStockCache();
        invalidateNotificationCache();
        return { success: true };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to update tag:',
            error instanceof Error ? error : new Error(String(error))
        );

        if (
            error instanceof Error &&
            'code' in error &&
            (error as { code: string }).code === '23505'
        ) {
            return {
                success: false,
                error: 'ID (Request/Send/Accept) sudah pernah digunakan di transaksi lain. Harap gunakan ID yang unik.',
            };
        }

        return {
            success: false,
            error: error instanceof Error ? error.message : 'Failed to update tag.',
        };
    }
}

export async function cancelTag(headerId: number, notes: string, type?: string) {
    const parsed = cancelTagSchema.safeParse({ headerId, notes, type: type ?? 'inout' });
    if (!parsed.success) {
        return {
            success: false,
            error: `Data pembatalan tidak valid: ${parsed.error.issues[0]?.message}`,
        };
    }

    try {
        const user = await getSessionUser();

        const rate = await rateLimit(`cancel_tag:${user.nik}`, 10, 60, { failClosed: true });
        if (!rate.success) {
            return {
                success: false,
                error: 'Terlalu banyak permintaan pembatalan tag. Silakan tunggu 1 menit.',
            };
        }

        if (user.isStaff) {
            if (type === 'return') {
                const ret = await db
                    .selectFrom('inventory.return_material_header')
                    .select('warehouse_id')
                    .where('id', '=', String(headerId))
                    .executeTakeFirst();

                if (!ret?.warehouse_id || !canAccessWarehouse(user, Number(ret.warehouse_id))) {
                    return {
                        success: false,
                        error: 'Akses ditolak: Anda tidak memiliki akses membatalkan transaksi ini.',
                    };
                }
            } else {
                const header = await db
                    .selectFrom('inventory.inout_tag_header as h')
                    .leftJoin('inventory.mas_wh as wh_from', 'wh_from.id', 'h.from_wh_id')
                    .leftJoin('inventory.mas_wh as wh_to', 'wh_to.id', 'h.to_wh_id')
                    .select([
                        'h.from_wh_id',
                        'h.to_wh_id',
                        'h.end_status',
                        'wh_from.pic_1 as from_pic_1',
                        'wh_from.pic_2 as from_pic_2',
                        'wh_to.pic_1 as to_pic_1',
                        'wh_to.pic_2 as to_pic_2',
                    ])
                    .where('h.id', '=', String(headerId))
                    .executeTakeFirst();

                if (!header) {
                    return { success: false, error: 'Transaksi tidak ditemukan.' };
                }

                if (!canCancelInOutTag(user, header, false)) {
                    return {
                        success: false,
                        error: 'Akses ditolak: Anda tidak memiliki akses membatalkan transaksi ini.',
                    };
                }
            }
        }

        await inventoryRepository.cancelInOutTag({
            headerId: parsed.data.headerId,
            type: parsed.data.type,
            reason: parsed.data.notes,
            userNik: user.nik,
        });

        revalidatePath('/apps/inout-tag');
        revalidatePath('/stock-inventory');
        revalidatePath('/stock-intech');
        invalidateLiveStockCache();
        invalidateNotificationCache();
        return { success: true };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to cancel tag:',
            error instanceof Error ? error : new Error(String(error))
        );
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Failed to cancel tag.',
        };
    }
}

export async function acceptReturnTag(headerId: number, acceptId: string, idemKey: string) {
    if (!idemKey) return { success: false, error: 'Security constraint: Idempotency key required' };

    const parsed = acceptReturnTagSchema.safeParse({ headerId, acceptId, idemKey });
    if (!parsed.success) {
        return { success: false, error: `Invalid input data: ${parsed.error.issues[0].message}` };
    }

    try {
        const user = await getSessionUser();
        if (!canPerformInOutTagUpdate(user) && !hasPermission(user, 'return:approve')) {
            return {
                success: false,
                error: 'Akses ditolak: Anda tidak memiliki izin untuk menerima transaksi return.',
            };
        }

        const scope = resolveWarehouseScope(user);
        if (scope.kind === 'none') {
            return {
                success: false,
                error: 'Akses ditolak: Anda tidak memiliki cakupan gudang untuk menerima transaksi ini.',
            };
        }

        if (user.isStaff || scope.kind === 'scoped') {
            const ret = await db
                .selectFrom('inventory.return_material_header')
                .select('warehouse_id')
                .where('id', '=', String(headerId))
                .executeTakeFirst();

            if (!ret) {
                return { success: false, error: 'Transaksi tidak ditemukan.' };
            }

            const targetWhId = Number(ret.warehouse_id);
            const allowed = user.isStaff
                ? canAccessWarehouse(user, targetWhId)
                : scope.kind !== 'scoped' || scope.ids.includes(targetWhId);
            if (!allowed) {
                return {
                    success: false,
                    error: 'Akses ditolak: hanya PIC gudang tujuan return yang dapat menerima transaksi ini.',
                };
            }
        }

        const { isDuplicate } = await checkAndStoreIdempotency(
            idemKey,
            { headerId, acceptId },
            async (data) => {
                await inventoryRepository.recordReturnMaterial({
                    headerId: Number(data.headerId),
                    acceptId: data.acceptId,
                    userNik: user.nik,
                });
                return true;
            }
        );

        if (isDuplicate)
            return { success: false, error: 'Transaksi ganda terdeteksi. Silakan tunggu.' };

        revalidatePath('/apps/inout-tag');
        revalidatePath('/stock-inventory');
        revalidatePath('/stock-intech');
        invalidateLiveStockCache();
        invalidateNotificationCache();
        return { success: true };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to accept return material:',
            error instanceof Error ? error : new Error(String(error))
        );
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Failed to accept return material.',
        };
    }
}
