'use server';

import { z } from 'zod';
import { getSessionUser } from '@/lib/auth-server';
import { db } from '@/lib/db/db';
import { actionLogger } from '@/lib/logger';
import { redis } from '@/lib/redis';
import { analyticsRepository } from '@/lib/repositories/analytics.repository';
import { inventoryRepository } from '@/lib/repositories/inventory.repository';

const performanceGroupBySchema = z.enum(['warehouse', 'service_area']).default('warehouse');

type LensaPerformanceData = {
    outLensa: Array<{ key: number | string; name: string; total: number; completed: number }>;
    rekonLensa: Array<{ key: number | string; name: string; total: number; completed: number }>;
    slaRekon: Array<{ key: number | string; name: string; total: number; completed: number }>;
};

function isLensaPerformanceData(value: unknown): value is LensaPerformanceData {
    if (!value || typeof value !== 'object') return false;
    const obj = value as Record<string, unknown>;
    return (
        Array.isArray(obj.outLensa) && Array.isArray(obj.rekonLensa) && Array.isArray(obj.slaRekon)
    );
}

function isWarehouseChampionResponse(value: unknown): value is WarehouseChampionResponse {
    if (!value || typeof value !== 'object') return false;
    const obj = value as Record<string, unknown>;
    return Array.isArray(obj.leaderboard) && typeof obj.updatedAt === 'string';
}

export type IntechLensaWarehouseMetric = {
    key: number | string;
    name: string;
    total: number;
    completed: number;
};

export type WarehouseMetricBreakdown = {
    total: number;
    completed: number;
    percentage: number;
};

export type WarehouseLeaderboardEntry = {
    key: number | string;
    name: string;
    score: number;
    totalTransactions: number;
    outLensa: WarehouseMetricBreakdown;
    rekonLensa: WarehouseMetricBreakdown;
    intechLensaVsMtms: WarehouseMetricBreakdown;
    slaRekon: WarehouseMetricBreakdown;
};

export type WarehouseChampionResponse = {
    champion: WarehouseLeaderboardEntry | null;
    leaderboard: WarehouseLeaderboardEntry[];
    updatedAt: string;
};

export async function getLensaWarehousePerformance(
    groupBy: 'warehouse' | 'service_area' = 'warehouse'
) {
    try {
        await getSessionUser();
        const parsedGroup = performanceGroupBySchema.safeParse(groupBy);
        if (!parsedGroup.success) {
            actionLogger.warn('Invalid groupBy for getLensaWarehousePerformance', {
                issues: parsedGroup.error.issues,
            });
            return { success: false, data: null };
        }
        const validGroupBy = parsedGroup.data;

        const cacheKey = `dashboard:lensa_warehouse_perf:${validGroupBy}`;
        try {
            const cached = await redis.get(cacheKey);
            if (cached) {
                const parsed: unknown = JSON.parse(cached);
                if (isLensaPerformanceData(parsed)) {
                    return { success: true, data: parsed };
                }
                actionLogger.warn('Ignoring malformed Lensa performance cache entry', {
                    cacheKey,
                });
            }
        } catch (cacheError: unknown) {
            actionLogger.warn(
                'Failed to read Lensa performance cache',
                cacheError instanceof Error ? cacheError : new Error(String(cacheError))
            );
        }

        const [outLensa, { rekon: rekonLensa, slaRekon }] = await Promise.all([
            analyticsRepository.getLensaOutPerformance(30, validGroupBy),
            analyticsRepository.getLensaRekonPerformance(30, validGroupBy),
        ]);

        const sortByCompletion = <
            T extends { total: number | string; completed: number | string; name: string },
        >(
            rows: T[]
        ): T[] =>
            [...rows].sort((left, right) => {
                const leftTotal = Number(left.total);
                const rightTotal = Number(right.total);
                const leftPercent = leftTotal === 0 ? 0 : Number(left.completed) / leftTotal;
                const rightPercent = rightTotal === 0 ? 0 : Number(right.completed) / rightTotal;
                return rightPercent - leftPercent || left.name.localeCompare(right.name);
            });

        const data = {
            outLensa: sortByCompletion(outLensa),
            rekonLensa: sortByCompletion(rekonLensa),
            slaRekon: sortByCompletion(slaRekon),
        };

        try {
            await redis.set(cacheKey, JSON.stringify(data), 'EX', 60);
        } catch (cacheError: unknown) {
            actionLogger.warn(
                'Failed to cache Lensa performance data',
                cacheError instanceof Error ? cacheError : new Error(String(cacheError))
            );
        }

        return {
            success: true,
            data,
        };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to fetch Lensa performance:',
            error instanceof Error ? error : new Error(String(error))
        );
        return { success: false, data: null };
    }
}

export async function getIntechLensaWarehousePerformance(
    groupBy: 'warehouse' | 'service_area' = 'warehouse'
): Promise<{
    success: boolean;
    data: IntechLensaWarehouseMetric[] | null;
    error?: string;
}> {
    try {
        await getSessionUser();
        const parsedGroup = performanceGroupBySchema.safeParse(groupBy);
        if (!parsedGroup.success) {
            actionLogger.warn('Invalid groupBy for getIntechLensaWarehousePerformance', {
                issues: parsedGroup.error.issues,
            });
            return { success: false, data: null, error: 'Parameter groupBy tidak valid' };
        }
        const validGroupBy = parsedGroup.data;

        const cacheKey = `dashboard:intech_lensa_perf:${validGroupBy}`;
        try {
            const cached = await redis.get(cacheKey);
            if (cached) {
                const parsed: unknown = JSON.parse(cached);
                if (Array.isArray(parsed)) {
                    return { success: true, data: parsed as IntechLensaWarehouseMetric[] };
                }
                actionLogger.warn('Ignoring malformed Intech Lensa performance cache entry', {
                    cacheKey,
                });
            }
        } catch (cacheError: unknown) {
            actionLogger.warn(
                'Failed to read Intech Lensa performance cache',
                cacheError instanceof Error ? cacheError : new Error(String(cacheError))
            );
        }

        // For dashboard & champions leaderboard, Intech Lensa performance represents
        // the competition across all warehouses or service areas (no PIC filter).
        const techQuery = db
            .selectFrom('hr.technicians as t')
            .innerJoin('inventory.mas_wh as wh', 'wh.id', 't.wh_id')
            .leftJoin('hr.branches as b', 'b.id', 't.branch_id')
            .select([
                't.nik',
                't.wh_id',
                'wh.name as warehouse_name',
                'b.service_area as service_area',
                't.ref_intech_lensa',
                't.exclude_intech_lensa',
            ])
            .where('t.wh_id', 'is not', null)
            .where('t.is_active', '=', true);

        const techRows = (await techQuery.execute()) as Array<{
            nik: string | null;
            wh_id: number | null;
            warehouse_name: string | null;
            service_area: string | null;
            ref_intech_lensa: unknown;
            exclude_intech_lensa: unknown;
        }>;

        const niks = techRows.map((r) => r.nik).filter((nik): nik is string => Boolean(nik));
        const mtmsStockRows =
            niks.length > 0 ? await inventoryRepository.getBatchTechnicianIntechStock(niks) : [];

        const mtmsStockByNik = new Map<string, Map<string, number>>();
        for (const row of mtmsStockRows) {
            if (!row.nik_teknisi || !row.material_code) continue;
            const techNik = row.nik_teknisi.trim();
            const matCode = row.material_code.trim().toUpperCase();
            let techMap = mtmsStockByNik.get(techNik);
            if (!techMap) {
                techMap = new Map();
                mtmsStockByNik.set(techNik, techMap);
            }
            techMap.set(matCode, Number(row.qty_intech ?? 0));
        }

        const isServiceArea = validGroupBy === 'service_area';
        const groupMap = new Map<
            number | string,
            { key: number | string; name: string; total: number; completed: number }
        >();

        for (const t of techRows) {
            if (!t.wh_id || !t.warehouse_name) continue;

            const groupKey = isServiceArea ? t.service_area || 'UNKNOWN' : t.wh_id;
            const groupName = isServiceArea ? t.service_area || 'UNKNOWN' : t.warehouse_name;

            if (isServiceArea && groupKey === 'UNKNOWN') continue;

            let groupData = groupMap.get(groupKey);
            if (!groupData) {
                groupData = { key: groupKey, name: groupName, total: 0, completed: 0 };
                groupMap.set(groupKey, groupData);
            }
            groupData.total++;

            const cached = t.ref_intech_lensa as {
                status?: string;
                materials?: Array<{ id_material?: string; stock_teknisi?: string | number }>;
            } | null;

            if (cached?.status === 'success' && Array.isArray(cached.materials)) {
                const techNik = (t.nik ?? '').trim();
                const techMtmsMap = mtmsStockByNik.get(techNik) ?? new Map<string, number>();

                const lensMap = new Map<string, number>();
                for (const material of cached.materials) {
                    if (!material.id_material) continue;
                    const code = material.id_material.trim().toUpperCase();
                    lensMap.set(code, Number.parseInt(String(material.stock_teknisi), 10) || 0);
                }

                // Parse exclude/normalization items
                const rawExcludes = t.exclude_intech_lensa as Array<{
                    id_material: string;
                    qty: number;
                    type?: 'subtract' | 'add';
                }> | null;
                const excludeMap = new Map<string, { qty: number; type: 'subtract' | 'add' }>();
                if (Array.isArray(rawExcludes)) {
                    for (const ex of rawExcludes) {
                        if (ex.id_material) {
                            excludeMap.set(ex.id_material.trim().toUpperCase(), {
                                qty: Number(ex.qty) || 0,
                                type: ex.type === 'add' ? 'add' : 'subtract',
                            });
                        }
                    }
                }

                const allCodes = new Set([...lensMap.keys(), ...techMtmsMap.keys()]);
                let isMatch = true;
                for (const code of allCodes) {
                    const rawLQty = lensMap.get(code) ?? 0;
                    const exItem = excludeMap.get(code);
                    const offset = exItem ? (exItem.type === 'add' ? exItem.qty : -exItem.qty) : 0;
                    const lQty = rawLQty + offset;
                    const mQty = techMtmsMap.get(code) ?? 0;
                    if (lQty !== mQty) {
                        isMatch = false;
                        break;
                    }
                }

                if (isMatch) {
                    groupData.completed++;
                }
            }
        }

        const rows = Array.from(groupMap.values());
        const sorted = [...rows].sort((left, right) => {
            const leftPercent = left.total === 0 ? 0 : left.completed / left.total;
            const rightPercent = right.total === 0 ? 0 : right.completed / right.total;
            return rightPercent - leftPercent || left.name.localeCompare(right.name);
        });

        try {
            await redis.set(cacheKey, JSON.stringify(sorted), 'EX', 60);
        } catch (cacheError: unknown) {
            actionLogger.warn(
                'Failed to cache Intech Lensa performance data',
                cacheError instanceof Error ? cacheError : new Error(String(cacheError))
            );
        }

        return { success: true, data: sorted };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to fetch Intech Lensa performance:',
            error instanceof Error ? error : new Error(String(error))
        );
        return {
            success: false,
            data: null,
            error: error instanceof Error ? error.message : 'Unknown error',
        };
    }
}

export async function getWarehouseLeaderboard(): Promise<{
    success: boolean;
    data: WarehouseChampionResponse | null;
    error?: string;
}> {
    try {
        await getSessionUser();
        const cacheKey = 'dashboard:warehouse_leaderboard_global';

        try {
            const cached = await redis.get(cacheKey);
            if (cached) {
                const parsed: unknown = JSON.parse(cached);
                if (isWarehouseChampionResponse(parsed)) {
                    return { success: true, data: parsed };
                }
                actionLogger.warn('Ignoring malformed warehouse leaderboard cache entry', {
                    cacheKey,
                });
            }
        } catch (cacheError: unknown) {
            actionLogger.warn(
                'Failed to read warehouse leaderboard cache',
                cacheError instanceof Error ? cacheError : new Error(String(cacheError))
            );
        }

        const [lensaResult, intechResult] = await Promise.all([
            getLensaWarehousePerformance(),
            getIntechLensaWarehousePerformance(),
        ]);

        const outRows =
            lensaResult.success && lensaResult.data?.outLensa ? lensaResult.data.outLensa : [];
        const rekonRows =
            lensaResult.success && lensaResult.data?.rekonLensa ? lensaResult.data.rekonLensa : [];
        const slaRows =
            lensaResult.success && lensaResult.data?.slaRekon ? lensaResult.data.slaRekon : [];
        const intechRows = intechResult.success && intechResult.data ? intechResult.data : [];

        const whMap = new Map<
            number,
            {
                key: number;
                name: string;
                outTotal: number;
                outCompleted: number;
                rekonTotal: number;
                rekonCompleted: number;
                intechTotal: number;
                intechCompleted: number;
                slaTotal: number;
                slaCompleted: number;
            }
        >();

        const getOrCreate = (key: number, name: string) => {
            let entry = whMap.get(key);
            if (!entry) {
                entry = {
                    key,
                    name,
                    outTotal: 0,
                    outCompleted: 0,
                    rekonTotal: 0,
                    rekonCompleted: 0,
                    intechTotal: 0,
                    intechCompleted: 0,
                    slaTotal: 0,
                    slaCompleted: 0,
                };
                whMap.set(key, entry);
            }
            return entry;
        };

        for (const item of outRows) {
            const entry = getOrCreate(Number(item.key), item.name);
            entry.outTotal += Number(item.total);
            entry.outCompleted += Number(item.completed);
        }

        for (const item of rekonRows) {
            const entry = getOrCreate(Number(item.key), item.name);
            entry.rekonTotal += Number(item.total);
            entry.rekonCompleted += Number(item.completed);
        }

        for (const item of slaRows) {
            const entry = getOrCreate(Number(item.key), item.name);
            entry.slaTotal += Number(item.total);
            entry.slaCompleted += Number(item.completed);
        }

        for (const item of intechRows) {
            const entry = getOrCreate(Number(item.key), item.name);
            entry.intechTotal += Number(item.total);
            entry.intechCompleted += Number(item.completed);
        }

        const calcPercentage = (completed: number, total: number) =>
            total === 0 ? 0 : Math.round((completed / total) * 100);

        const leaderboard: WarehouseLeaderboardEntry[] = Array.from(whMap.values()).map((wh) => {
            const pctOut = calcPercentage(wh.outCompleted, wh.outTotal);
            const pctRekon = calcPercentage(wh.rekonCompleted, wh.rekonTotal);
            const pctIntech = calcPercentage(wh.intechCompleted, wh.intechTotal);
            const pctSla = calcPercentage(wh.slaCompleted, wh.slaTotal);

            const score = Math.round(((pctOut + pctRekon + pctIntech + pctSla) / 4) * 10) / 10;
            const totalTransactions = wh.outTotal + wh.rekonTotal + wh.intechTotal + wh.slaTotal;

            return {
                key: wh.key,
                name: wh.name,
                score,
                totalTransactions,
                outLensa: { total: wh.outTotal, completed: wh.outCompleted, percentage: pctOut },
                rekonLensa: {
                    total: wh.rekonTotal,
                    completed: wh.rekonCompleted,
                    percentage: pctRekon,
                },
                intechLensaVsMtms: {
                    total: wh.intechTotal,
                    completed: wh.intechCompleted,
                    percentage: pctIntech,
                },
                slaRekon: {
                    total: wh.slaTotal,
                    completed: wh.slaCompleted,
                    percentage: pctSla,
                },
            };
        });

        leaderboard.sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            if (b.totalTransactions !== a.totalTransactions)
                return b.totalTransactions - a.totalTransactions;
            return a.name.localeCompare(b.name);
        });

        const champion =
            leaderboard.find((w) => w.totalTransactions > 0) ||
            (leaderboard.length > 0 ? leaderboard[0] : null);

        const responseData: WarehouseChampionResponse = {
            champion,
            leaderboard,
            updatedAt: new Date().toISOString(),
        };

        try {
            await redis.set(cacheKey, JSON.stringify(responseData), 'EX', 60);
        } catch (cacheError: unknown) {
            actionLogger.warn(
                'Failed to cache warehouse leaderboard',
                cacheError instanceof Error ? cacheError : new Error(String(cacheError))
            );
        }

        return { success: true, data: responseData };
    } catch (error: unknown) {
        actionLogger.error(
            'Failed to fetch warehouse leaderboard:',
            error instanceof Error ? error : new Error(String(error))
        );
        return {
            success: false,
            data: null,
            error: error instanceof Error ? error.message : 'Unknown error',
        };
    }
}
