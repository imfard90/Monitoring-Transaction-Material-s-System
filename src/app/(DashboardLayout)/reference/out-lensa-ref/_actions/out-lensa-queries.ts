'use server';

import { sql } from 'kysely';
import { revalidatePath } from 'next/cache';
import { getSessionUser } from '@/lib/auth-server';
import { getOrSetLru, masterDataLru } from '@/lib/cache/lru-cache';
import { db } from '@/lib/db/db';
import { resolveWarehouseScope, warehouseScopeCacheKey } from '@/lib/policies';
import { redis } from '@/lib/redis';
import { scraperLogRepository } from '@/lib/repositories/scraper-log.repository';
import { parsePaginationParams } from '@/lib/utils/pagination';
import {
    canonicalizeWarehouseWithDirectory,
    getWarehouseAliasDirectory,
    isMasterWarehouseInDirectory,
} from '@/lib/warehouse-alias.server';
import { expandWarehouseAliases } from '@/lib/warehouse-helper';
import {
    type ActiveScraperJobLookupResult,
    getActiveScraperJobState,
} from '@/lib/workers/active-scraper-job';

export interface ScraperLastUpdateInfo {
    timestamp: string;
    action: 'system' | 'manual';
    resume_result: string;
}

export interface OutLensaHeader {
    id: string;
    reservation_id: string | null;
    tgl_entry: string | null;
    formatted_date: string | Date | null;
    nama_gudang: string | null;
    service_area?: string | null;
    gi_number: string | null;
    status_proses: string | null;
    nik_pemakai: string | null;
    reservation_id_sap: string | null;
    sap_out_check: boolean | null;
    mitra: string | null;
    materials?: OutLensaDetail[];
}

export interface OutLensaDetail {
    id: string;
    header_id: string | null;
    material_id: string | null;
    material_desc: string | null;
    qty_approve: number | null;
    sap_out_matched: boolean | null;
}

export interface PaginatedOutLensaResult {
    headers: OutLensaHeader[];
    warehouses: string[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
    lastUpdate?: ScraperLastUpdateInfo | null;
}

export interface GetOutLensaRefListOptions {
    page?: number;
    pageSize?: number;
    warehouseFilter?: string;
    search?: string;
}

export async function getOutLensaRefList(options: GetOutLensaRefListOptions = {}) {
    const { page, pageSize, offset } = parsePaginationParams(options.page, options.pageSize);
    const { warehouseFilter, search } = options;

    try {
        const [user, aliasDir] = await Promise.all([
            getSessionUser(),
            getWarehouseAliasDirectory(),
        ]);
        const scope = resolveWarehouseScope(user);

        if (scope.kind === 'none') {
            return {
                success: true,
                data: {
                    headers: [],
                    warehouses: [],
                    total: 0,
                    page: 1,
                    pageSize,
                    totalPages: 0,
                    lastUpdate: null,
                },
            };
        }

        let whNames: string[] = [];
        if (scope.kind === 'scoped') {
            const whs = await db
                .selectFrom('inventory.mas_wh')
                .select('name')
                .where(sql<boolean>`${sql.ref('id')} = ANY(${scope.ids}::int[])`)
                .execute();
            whNames = expandWarehouseAliases(
                whs.map((w) => w.name as string).filter(Boolean),
                aliasDir.groups
            );
            if (whNames.length === 0) {
                return {
                    success: true,
                    data: {
                        headers: [],
                        warehouses: [],
                        total: 0,
                        page: 1,
                        pageSize,
                        totalPages: 0,
                        lastUpdate: null,
                    },
                };
            }
        }

        // Determine warehouse filter (scoped warehouse list or custom filter)
        let filterWarehouse: string[] | undefined;
        if (warehouseFilter && warehouseFilter !== 'all') {
            const expanded = expandWarehouseAliases(warehouseFilter, aliasDir.groups);
            if (scope.kind === 'scoped') {
                const allowedSet = new Set(whNames);
                filterWarehouse = expanded.filter((name) => allowedSet.has(name));
                if (filterWarehouse.length === 0) {
                    return {
                        success: true,
                        data: {
                            headers: [],
                            warehouses: Array.from(new Set(whNames)).sort(),
                            total: 0,
                            page,
                            pageSize,
                            totalPages: 0,
                            lastUpdate: null,
                        },
                    };
                }
            } else {
                filterWarehouse = expanded;
            }
        } else if (scope.kind === 'scoped' && whNames.length > 0) {
            filterWarehouse = whNames;
        }

        // Get total count first
        let countQuery = db
            .selectFrom('inventory.out_lensa_ref_header as olh')
            .select((eb) => eb.fn.count('olh.id').as('total'));

        if (filterWarehouse) {
            countQuery = countQuery.where(
                sql<boolean>`${sql.ref('olh.nama_gudang')} = ANY(${filterWarehouse}::text[])`
            );
        }

        if (search?.trim()) {
            const s = `%${search.trim()}%`;
            countQuery = countQuery
                .leftJoin('hr.technicians as t', 't.nik', 'olh.nik_pemakai')
                .leftJoin('hr.branches as b', 'b.id', 't.branch_id')
                .where((eb) =>
                    eb.or([
                        eb('olh.reservation_id', 'ilike', s),
                        eb('olh.gi_number', 'ilike', s),
                        eb('olh.nik_pemakai', 'ilike', s),
                        eb('olh.reservation_id_sap', 'ilike', s),
                        eb('olh.mitra', 'ilike', s),
                        eb('olh.nama_gudang', 'ilike', s),
                        eb('b.service_area', 'ilike', s),
                    ])
                );
        }

        // Fetch count, filter options, paginated headers, and last scraper log in parallel
        let warehouseOptionsQuery = db
            .selectFrom('inventory.out_lensa_ref_header')
            .select('nama_gudang')
            .distinct()
            .orderBy('nama_gudang', 'asc');
        if (scope.kind === 'scoped' && whNames.length > 0) {
            warehouseOptionsQuery = warehouseOptionsQuery.where(
                sql<boolean>`${sql.ref('nama_gudang')} = ANY(${whNames}::text[])`
            );
        }

        // Fetch paginated headers with Service Area from HR
        let headerQuery = db
            .selectFrom('inventory.out_lensa_ref_header as olh')
            .leftJoin('hr.technicians as t', 't.nik', 'olh.nik_pemakai')
            .leftJoin('hr.branches as b', 'b.id', 't.branch_id')
            .select([
                'olh.id',
                'olh.reservation_id',
                'olh.project_id',
                'olh.mitra',
                'olh.nik_pemakai',
                'olh.created_at',
                'olh.updated_at',
                'olh.tgl_entry',
                'olh.nama_gudang',
                'olh.regional',
                'olh.reservation_id_sap',
                'olh.scraped_by_username',
                'olh.gi_number',
                'olh.status_proses',
                'olh.sap_out_check',
                'olh.formatted_date',
                'b.service_area as service_area',
            ])
            .orderBy('olh.formatted_date', 'desc')
            .limit(pageSize)
            .offset(offset);

        if (filterWarehouse) {
            headerQuery = headerQuery.where(
                sql<boolean>`${sql.ref('olh.nama_gudang')} = ANY(${filterWarehouse}::text[])`
            );
        }

        if (search?.trim()) {
            const s = `%${search.trim()}%`;
            headerQuery = headerQuery.where((eb) =>
                eb.or([
                    eb('olh.reservation_id', 'ilike', s),
                    eb('olh.gi_number', 'ilike', s),
                    eb('olh.nik_pemakai', 'ilike', s),
                    eb('olh.reservation_id_sap', 'ilike', s),
                    eb('olh.mitra', 'ilike', s),
                    eb('olh.nama_gudang', 'ilike', s),
                    eb('b.service_area', 'ilike', s),
                ])
            );
        }

        const warehouseCacheKey = `filter:out_lensa_wh:${warehouseScopeCacheKey(scope)}`;
        const [countResult, warehouseRows, headers, lastLog] = await Promise.all([
            countQuery.executeTakeFirst(),
            getOrSetLru(
                masterDataLru,
                warehouseCacheKey,
                () => warehouseOptionsQuery.execute(),
                120 * 1000
            ),
            headerQuery.execute(),
            scraperLogRepository.getLatestLog('out_lensa'),
        ]);
        const total = Number(countResult?.total ?? 0);
        const hasAliasDir = aliasDir.aliasNames.length > 0;
        const warehouses = Array.from(
            new Set(
                warehouseRows
                    .map((row) => row.nama_gudang?.trim() ?? '')
                    .filter(
                        (name) =>
                            Boolean(name) &&
                            (!hasAliasDir || isMasterWarehouseInDirectory(name, aliasDir))
                    )
                    .map((name) =>
                        hasAliasDir ? canonicalizeWarehouseWithDirectory(name, aliasDir) : name
                    )
            )
        ).sort();
        const lastUpdate: ScraperLastUpdateInfo | null = lastLog
            ? {
                  timestamp: lastLog.timestamp.toISOString(),
                  action: lastLog.action,
                  resume_result: lastLog.resume_result,
              }
            : null;

        if (headers.length === 0) {
            return {
                success: true,
                data: {
                    headers: [],
                    warehouses,
                    total,
                    page,
                    pageSize,
                    totalPages: Math.ceil(total / pageSize),
                    lastUpdate,
                },
            };
        }

        const headerIds = headers.map((h) => h.id as string);

        // Batch fetch details for all headers (fixes N+1 pattern)
        const details = await db
            .selectFrom('inventory.out_lensa_ref_list')
            .selectAll()
            .where(sql<boolean>`${sql.ref('header_id')} = ANY(${headerIds}::uuid[])`)
            .execute();

        // Get SAP out items for matching in one query
        const giNumbers = headers
            .map((h) => h.gi_number?.trim())
            .filter((n): n is string => Boolean(n));
        const reservationIds = headers
            .map((h) => h.reservation_id?.trim())
            .filter((n): n is string => Boolean(n));

        const sapOutMap: Map<string, { material_id: string; qty_req: number }[]> = new Map();
        if (giNumbers.length > 0 || reservationIds.length > 0) {
            let sapQuery = db
                .selectFrom('inventory.sap_out_header')
                .select(['id', 'sap_number', 'request_id']);

            if (giNumbers.length > 0 && reservationIds.length > 0) {
                sapQuery = sapQuery.where(
                    sql<boolean>`(${sql.ref('sap_number')} = ANY(${giNumbers}::text[]) OR ${sql.ref('request_id')} = ANY(${reservationIds}::text[]))`
                );
            } else if (giNumbers.length > 0) {
                sapQuery = sapQuery.where(
                    sql<boolean>`${sql.ref('sap_number')} = ANY(${giNumbers}::text[])`
                );
            } else {
                sapQuery = sapQuery.where(
                    sql<boolean>`${sql.ref('request_id')} = ANY(${reservationIds}::text[])`
                );
            }

            const sapHeaders = await sapQuery.execute();
            const sapHeaderIds = sapHeaders.map((sh) => sh.id);

            if (sapHeaderIds.length > 0) {
                const sapItems = await db
                    .selectFrom('inventory.sap_out_items as si')
                    .innerJoin('inventory.materials as m', 'm.id', 'si.designator_id')
                    .select(['si.header_id', 'm.code as material_id', 'si.qty_req'])
                    .where(
                        sql<boolean>`${sql.ref('si.header_id')} = ANY(${sapHeaderIds}::bigint[])`
                    )
                    .execute();

                const itemsByHeaderId = new Map<
                    string,
                    { material_id: string; qty_req: number }[]
                >();
                for (const item of sapItems) {
                    if (item.header_id) {
                        const headerKey = String(item.header_id);
                        const existing = itemsByHeaderId.get(headerKey) ?? [];
                        existing.push({
                            material_id: item.material_id ?? '',
                            qty_req: Number(item.qty_req),
                        });
                        itemsByHeaderId.set(headerKey, existing);
                    }
                }

                // Map by both trimmed sap_number and trimmed request_id
                for (const sh of sapHeaders) {
                    const items = itemsByHeaderId.get(String(sh.id)) ?? [];
                    if (sh.sap_number?.trim()) {
                        sapOutMap.set(sh.sap_number.trim(), items);
                    }
                    if (sh.request_id?.trim()) {
                        sapOutMap.set(sh.request_id.trim(), items);
                    }
                }
            }
        }

        // Build result with materials attached
        const result: OutLensaHeader[] = headers.map((h) => {
            const headerDetails = details.filter((d) => d.header_id === h.id);

            // Match with SAP out items
            const matchedDetails: OutLensaDetail[] = headerDetails.map((d) => {
                let sap_out_matched: boolean | null = null;
                const sapItems =
                    (h.gi_number ? sapOutMap.get(h.gi_number.trim()) : undefined) ??
                    (h.reservation_id ? sapOutMap.get(h.reservation_id.trim()) : undefined);
                if (sapItems && sapItems.length > 0) {
                    const sapItem = sapItems.find(
                        (si) =>
                            si.material_id === d.material_id && si.qty_req === Number(d.qty_approve)
                    );
                    if (sapItem) sap_out_matched = true;
                }
                return {
                    id: String(d.id),
                    header_id: d.header_id,
                    material_id: d.material_id,
                    material_desc: d.material_desc,
                    qty_approve: d.qty_approve ? Number(d.qty_approve) : null,
                    sap_out_matched,
                };
            });

            const gi = h.gi_number?.trim();
            const res = h.reservation_id?.trim();
            const hasMatchedSap = Boolean((gi && sapOutMap.has(gi)) || (res && sapOutMap.has(res)));
            const isSapOutCheck = Boolean(h.sap_out_check || hasMatchedSap);

            return {
                id: String(h.id),
                reservation_id: h.reservation_id,
                tgl_entry: h.tgl_entry,
                formatted_date: h.formatted_date,
                nama_gudang: hasAliasDir
                    ? canonicalizeWarehouseWithDirectory(h.nama_gudang, aliasDir) || h.nama_gudang
                    : h.nama_gudang,
                service_area: h.service_area ?? null,
                gi_number: h.gi_number,
                status_proses: h.status_proses,
                nik_pemakai: h.nik_pemakai,
                reservation_id_sap: h.reservation_id_sap,
                sap_out_check: isSapOutCheck,
                mitra: h.mitra,
                materials: matchedDetails,
            };
        });

        return {
            success: true,
            data: {
                headers: result,
                warehouses,
                total,
                page,
                pageSize,
                totalPages: Math.ceil(total / pageSize),
                lastUpdate,
            },
        };
    } catch (error: unknown) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error',
        };
    }
}

export async function getOutLensaFilterOptions() {
    try {
        const [{ isStaff, warehouseIds }, aliasDir] = await Promise.all([
            getSessionUser(),
            getWarehouseAliasDirectory(),
        ]);

        let whNames: string[] = [];
        if (isStaff) {
            if (warehouseIds.length === 0) {
                return { warehouses: [] };
            }
            const whs = await db
                .selectFrom('inventory.mas_wh')
                .select('name')
                .where(sql<boolean>`${sql.ref('id')} = ANY(${warehouseIds as number[]}::int[])`)
                .execute();
            whNames = expandWarehouseAliases(
                whs.map((w: Record<string, unknown>) => w.name as string).filter(Boolean),
                aliasDir.groups
            );
        }

        let whQuery = db
            .selectFrom('inventory.out_lensa_ref_header')
            .select('nama_gudang')
            .distinct()
            .orderBy('nama_gudang', 'asc');

        if (isStaff && whNames.length > 0) {
            whQuery = whQuery.where(
                sql<boolean>`${sql.ref('nama_gudang')} = ANY(${whNames}::text[])`
            );
        }
        const whs = await whQuery.execute();
        const hasAliasDir = aliasDir.aliasNames.length > 0;

        return {
            warehouses: Array.from(
                new Set(
                    whs
                        .map((w) => w.nama_gudang?.trim() ?? '')
                        .filter(
                            (name) =>
                                Boolean(name) &&
                                (!hasAliasDir || isMasterWarehouseInDirectory(name, aliasDir))
                        )
                        .map((name) =>
                            hasAliasDir ? canonicalizeWarehouseWithDirectory(name, aliasDir) : name
                        )
                )
            ).sort(),
        };
    } catch {
        return { warehouses: [] };
    }
}

export async function checkScrapingStatus(jobId: string) {
    let user: Awaited<ReturnType<typeof getSessionUser>> | null = null;
    try {
        user = await getSessionUser();
    } catch {
        return { status: 'unauthorized' };
    }
    if (!user || user.isStaff) return { status: 'unauthorized' };
    if (typeof jobId !== 'string' || !jobId.startsWith('out_lensa_scrape_')) {
        return { status: 'not_found' };
    }

    const data = await redis.get(`job:${jobId}`);
    if (!data) return { status: 'not_found' };

    try {
        const parsed: unknown = JSON.parse(data);
        if (
            typeof parsed !== 'object' ||
            parsed === null ||
            Array.isArray(parsed) ||
            typeof (parsed as { status?: unknown }).status !== 'string'
        ) {
            return { status: 'error', error: 'Format status job di server tidak valid.' };
        }
        const payload = parsed as {
            status: string;
            data?: { newCount?: number };
            error?: string;
            message?: string;
        };
        if (payload.status === 'success') {
            revalidatePath('/reference/out-lensa-ref');
            revalidatePath('/form/out-sap');
        }
        return payload;
    } catch {
        return { status: 'error', error: 'Format status job di server tidak valid.' };
    }
}

/**
 * Check active manual or scheduled Out Lensa scraping job for resume on mount/refresh.
 */
export async function getActiveOutScrapingJob(): Promise<ActiveScraperJobLookupResult> {
    let user: Awaited<ReturnType<typeof getSessionUser>> | null = null;
    try {
        user = await getSessionUser();
    } catch {
        return { status: 'unauthorized' };
    }
    if (!user || user.isStaff) return { status: 'unauthorized' };

    const job = await getActiveScraperJobState({
        lockKey: 'lock:out_lensa_scrape',
        jobPrefix: 'out_lensa_scrape_',
        cronTypes: ['out_lensa'],
    });

    return job ? { status: 'active', job } : { status: 'idle' };
}

export async function getOutLensaRefDetails(headerId: string) {
    try {
        // Otorisasi + scoping gudang (AGENTS.md §1.1).
        // Staff hanya boleh membaca detail OUT dari gudang tempatnya terdaftar.
        const { isStaff, warehouseIds } = await getSessionUser();
        if (isStaff && warehouseIds.length === 0) {
            return { success: false, error: 'Akses gudang ditolak' };
        }

        let detailQuery = db
            .selectFrom('inventory.out_lensa_ref_list')
            .innerJoin(
                'inventory.out_lensa_ref_header as h',
                'h.id',
                'inventory.out_lensa_ref_list.header_id'
            )
            .selectAll('inventory.out_lensa_ref_list')
            .where('inventory.out_lensa_ref_list.header_id', '=', headerId);

        if (isStaff) {
            const [whs, aliasDir] = await Promise.all([
                db
                    .selectFrom('inventory.mas_wh')
                    .select('name')
                    .where(sql<boolean>`${sql.ref('id')} = ANY(${warehouseIds}::int[])`)
                    .execute(),
                getWarehouseAliasDirectory(),
            ]);
            const whNames = expandWarehouseAliases(
                whs.map((w) => w.name as string).filter(Boolean),
                aliasDir.groups
            );
            if (whNames.length === 0) {
                return { success: false, error: 'Akses gudang ditolak' };
            }
            detailQuery = detailQuery.where(
                sql<boolean>`${sql.ref('h.nama_gudang')} = ANY(${whNames}::text[])`
            );
        }

        const details = await detailQuery.execute();

        const header = await db
            .selectFrom('inventory.out_lensa_ref_header')
            .select(['gi_number', 'reservation_id'])
            .where('id', '=', headerId)
            .executeTakeFirst();

        let sapItems: { material_id: string; qty_req: number }[] = [];
        const giNum = header?.gi_number?.trim();
        const resId = header?.reservation_id?.trim();
        if (giNum || resId) {
            let sapHeaderQuery = db.selectFrom('inventory.sap_out_header').select(['id']);

            if (giNum && resId) {
                sapHeaderQuery = sapHeaderQuery.where((eb) =>
                    eb.or([eb('sap_number', '=', giNum), eb('request_id', '=', resId)])
                );
            } else if (giNum) {
                sapHeaderQuery = sapHeaderQuery.where('sap_number', '=', giNum);
            } else if (resId) {
                sapHeaderQuery = sapHeaderQuery.where('request_id', '=', resId);
            }

            const sapHeader = await sapHeaderQuery.executeTakeFirst();

            if (sapHeader) {
                const rawSapItems = await db
                    .selectFrom('inventory.sap_out_items as si')
                    .innerJoin('inventory.materials as m', 'm.id', 'si.designator_id')
                    .select(['m.code as material_id', 'si.qty_req'])
                    .where('si.header_id', '=', sapHeader.id)
                    .execute();
                sapItems = rawSapItems.map((si) => ({
                    material_id: si.material_id ?? '',
                    qty_req: Number(si.qty_req),
                }));
            }
        }

        const data: OutLensaDetail[] = details.map((d) => {
            let matched = false;
            if (sapItems.length > 0) {
                const sapItem = sapItems.find(
                    (si) => si.material_id === d.material_id && si.qty_req === Number(d.qty_approve)
                );
                if (sapItem) matched = true;
            }
            return {
                id: String(d.id),
                header_id: d.header_id,
                material_id: d.material_id,
                material_desc: d.material_desc,
                qty_approve: d.qty_approve ? Number(d.qty_approve) : null,
                sap_out_matched: matched,
            };
        });

        return { success: true, data };
    } catch (error: unknown) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error',
        };
    }
}

export interface OutLensaReservationOption {
    value: string;
    label: string;
    gi_number: string | null;
    nama_gudang: string | null;
    has_details: boolean;
}

export async function getOutLensaReservationIdOptions(): Promise<{
    success: boolean;
    data?: OutLensaReservationOption[];
    error?: string;
}> {
    try {
        const [{ isStaff, warehouseIds }, aliasDir] = await Promise.all([
            getSessionUser(),
            getWarehouseAliasDirectory(),
        ]);

        let whNames: string[] = [];
        if (isStaff) {
            if (warehouseIds.length === 0) {
                return { success: true, data: [] };
            }
            const allowedWhNames = await db
                .selectFrom('inventory.mas_wh')
                .select('name')
                .where(sql<boolean>`${sql.ref('id')} = ANY(${warehouseIds}::int[])`)
                .execute();
            whNames = expandWarehouseAliases(
                allowedWhNames.map((w) => w.name),
                aliasDir.groups
            );
        }

        let query = db
            .selectFrom('inventory.out_lensa_ref_header as h')
            .leftJoin('inventory.out_lensa_ref_list as l', 'l.header_id', 'h.id')
            .select([
                'h.id',
                'h.reservation_id',
                'h.gi_number',
                'h.nama_gudang',
                sql<number>`count(l.id)`.as('item_count'),
            ])
            .where('h.reservation_id', 'is not', null)
            .groupBy(['h.id', 'h.reservation_id', 'h.gi_number', 'h.nama_gudang'])
            .having(sql`count(l.id)`, '=', 0);

        if (isStaff && whNames.length > 0) {
            query = query.where(
                sql<boolean>`${sql.ref('h.nama_gudang')} = ANY(${whNames}::text[])`
            );
        }

        // Hanya data yang belum memiliki detail material
        const rows = await query.orderBy('h.id', 'desc').limit(300).execute();

        const options: OutLensaReservationOption[] = rows.map((r) => {
            const resId = String(r.reservation_id);
            const gi = r.gi_number ? `GI: ${r.gi_number}` : 'Tanpa No GI';
            const gd = r.nama_gudang ? ` (${r.nama_gudang})` : '';
            return {
                value: resId,
                label: `${resId} — ${gi}${gd}`,
                gi_number: r.gi_number,
                nama_gudang: r.nama_gudang,
                has_details: false,
            };
        });

        return { success: true, data: options };
    } catch (error: unknown) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Gagal memuat opsi reservation ID',
        };
    }
}
