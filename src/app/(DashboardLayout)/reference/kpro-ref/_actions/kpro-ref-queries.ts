'use server';

import { getSessionUser } from '@/lib/auth-server';
import { actionLogger } from '@/lib/logger';
import {
    fetchKproRefData,
    type GetKproRefListOptions,
    type KproRefItem,
    type PaginatedKproRefResult,
} from '../_lib/kpro-ref-data';

export type { GetKproRefListOptions, KproRefItem, PaginatedKproRefResult };

export async function getKproRefList(options: GetKproRefListOptions = {}) {
    try {
        // 1. Otorisasi MTMS (§1.1): Wajib memanggil getSessionUser()
        await getSessionUser();

        const data = await fetchKproRefData(options);

        return {
            success: true,
            data,
        };
    } catch (err) {
        actionLogger.error(
            'Failed to get K-PRO ref list',
            err instanceof Error ? err : new Error(String(err))
        );
        return {
            success: false,
            error: err instanceof Error ? err.message : 'Gagal memuat data referensi K-PRO',
        };
    }
}
