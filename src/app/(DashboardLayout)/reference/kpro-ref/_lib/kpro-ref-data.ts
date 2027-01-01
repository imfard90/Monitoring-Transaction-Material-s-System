import { getOrSetLru, masterDataLru } from '@/lib/cache/lru-cache';
import { pool } from '@/lib/db/db';
import { kproRepository } from '@/lib/repositories/kpro.repository';

export interface KproRefItem {
    id: number | string;
    status_update: string | Date | null;
    wonum: string;
    scorderno: string | null;
    sto: string | null;
    servicenum: string | null;
    package_name: string | null;
    datel_baru: string | null;
    rekon_lensa: boolean;
    nte: string;
}

export interface GetKproRefListOptions {
    page?: number;
    pageSize?: number;
    datelFilter?: string;
    search?: string;
}

export interface PaginatedKproRefResult {
    items: KproRefItem[];
    datelOptions: string[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
    lastUpdate?: {
        lastUpdatedAt: Date | null;
        totalRecords: number;
    } | null;
}

/**
 * Mengambil data referensi K-PRO Fulfillment (district_tif = LAMONGAN, 90 hari terakhir).
 * Caller WAJIB memverifikasi otorisasi sesi (getPageSessionUser / getSessionUser) sebelum memanggil fungsi ini.
 */
export async function fetchKproRefData(
    options: GetKproRefListOptions = {}
): Promise<PaginatedKproRefResult> {
    const { page = 1, pageSize = 20, datelFilter = 'all', search = '' } = options;

    const safePage = Number.isFinite(page) ? Math.max(1, Math.trunc(page)) : 1;
    const safePageSize = Number.isFinite(pageSize)
        ? Math.min(100, Math.max(10, Math.trunc(pageSize)))
        : 20;
    const offset = (safePage - 1) * safePageSize;

    const datelSql = `
        SELECT DISTINCT datel_baru
        FROM public.data_kpro
        WHERE district_tif = 'LAMONGAN' AND datel_baru IS NOT NULL
        ORDER BY datel_baru ASC;
    `;

    // Fixed district_tif = 'LAMONGAN' dan rentang 90 hari terakhir
    const whereClauses: string[] = [
        "k.district_tif = 'LAMONGAN'",
        "k.statusdate >= NOW() - INTERVAL '90 days'",
    ];
    const queryParams: unknown[] = [];
    let paramIndex = 1;

    if (datelFilter && datelFilter !== 'all') {
        whereClauses.push(`k.datel_baru = $${paramIndex++}`);
        queryParams.push(datelFilter);
    }

    const trimmedSearch = search.trim();
    if (trimmedSearch) {
        const searchPattern = `%${trimmedSearch}%`;
        // Ekspresi gabungan mengaktifkan partial GIN trigram index idx_kpro_lamongan_search_trgm,
        // sementara kondisi per-kolom menjaga semantik pencocokan tepat seperti semula (tidak lintas kolom).
        whereClauses.push(`(
            (COALESCE(k.wonum::text, '') || ' ' || COALESCE(k.scorderno::text, '') || ' ' || COALESCE(k.sto::text, '') || ' ' || COALESCE(k.servicenum::text, '') || ' ' || COALESCE(k.package_name::text, '')) ILIKE $${paramIndex}
            AND (
                k.wonum ILIKE $${paramIndex} OR
                k.scorderno ILIKE $${paramIndex} OR
                k.sto ILIKE $${paramIndex} OR
                k.servicenum ILIKE $${paramIndex} OR
                k.package_name ILIKE $${paramIndex}
            )
        )`);
        queryParams.push(searchPattern);
        paramIndex++;
    }

    const whereSql = `WHERE ${whereClauses.join(' AND ')}`;

    const countSql = `
        SELECT COUNT(*) as total
        FROM public.data_kpro k
        ${whereSql};
    `;

    // CTE `paged` membatasi baris ke pageSize terlebih dahulu agar EXISTS rekon_lensa
    // hanya dievaluasi untuk baris pada halaman aktif (bukan ribuan baris sebelum LIMIT).
    const dataSql = `
        WITH paged AS (
            SELECT
                k.id,
                k.statusdate,
                k.wonum,
                k.scorderno,
                k.sto,
                k.servicenum,
                k.package_name,
                k.datel_baru
            FROM public.data_kpro k
            ${whereSql}
            ORDER BY k.statusdate DESC NULLS LAST, k.id DESC
            LIMIT $${paramIndex++} OFFSET $${paramIndex++}
        )
        SELECT
            p.id,
            p.statusdate AS status_update,
            p.wonum,
            p.scorderno,
            p.sto,
            p.servicenum,
            p.package_name,
            p.datel_baru,
            (
                EXISTS (
                    SELECT 1
                    FROM inventory.rekon_used_header ruh
                    WHERE ruh.wo_number = p.scorderno
                )
                OR EXISTS (
                    SELECT 1
                    FROM inventory.rekon_used_header ruh
                    WHERE ruh.wo_number = NULLIF(split_part(p.scorderno::text, '_', 1), '')::varchar
                )
            ) AS rekon_lensa
        FROM paged p
        ORDER BY p.statusdate DESC NULLS LAST, p.id DESC;
    `;

    const [datelOptions, countRes, dataRes, syncInfo] = await Promise.all([
        getOrSetLru(
            masterDataLru,
            'kpro:datel_options',
            async () => {
                const res = await pool.query<{ datel_baru: string }>(datelSql);
                return res.rows.map((r) => r.datel_baru);
            },
            300 * 1000
        ),
        pool.query<{ total: string }>(countSql, queryParams),
        pool.query<Omit<KproRefItem, 'nte'>>(dataSql, [...queryParams, safePageSize, offset]),
        kproRepository.getLastSyncInfo({ includeTotal: false }).catch(() => null),
    ]);
    const total = Number(countRes.rows[0]?.total || 0);
    const totalPages = Math.ceil(total / safePageSize);

    const items: KproRefItem[] = dataRes.rows.map((row) => ({
        id: row.id,
        status_update: row.status_update,
        wonum: row.wonum,
        scorderno: row.scorderno,
        sto: row.sto,
        servicenum: row.servicenum,
        package_name: row.package_name,
        datel_baru: row.datel_baru,
        rekon_lensa: Boolean(row.rekon_lensa),
        nte: 'Coming Soon',
    }));

    return {
        items,
        datelOptions,
        total,
        page: safePage,
        pageSize: safePageSize,
        totalPages,
        lastUpdate: syncInfo
            ? {
                  lastUpdatedAt: syncInfo.lastUpdatedAt,
                  totalRecords: syncInfo.totalRecords,
              }
            : null,
    };
}
