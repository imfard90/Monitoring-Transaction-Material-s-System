import { describe, expect, it, vi } from 'vitest';

const mockPoolQuery = vi.fn();

vi.mock('@/lib/db/db', () => ({
    pool: {
        query: (...args: unknown[]) => mockPoolQuery(...args),
    },
    db: {},
}));

import { masterDataLru } from '@/lib/cache/lru-cache';
import {
    canonicalizeWarehouseWithDirectory,
    expandWarehouseAliasesFromDb,
    getMasterWarehouseAliasNames,
    getWarehouseAliasDirectory,
} from '@/lib/warehouse-alias.server';
import {
    expandWarehouseAliases,
    findMatchingMasterWarehouse,
    isMasterWarehouse,
    isSameWarehouse,
    normalizeWarehouseKey,
    toCanonicalWarehouseName,
} from '@/lib/warehouse-helper';

describe('warehouse-helper', () => {
    const dbAliasGroups = [
        ['SO Karangpilang', 'SO Karang Pilang'],
        ['SO Gresik', 'Gresik'],
        ['SO Lamongan', 'Lamongan'],
        ['SO Tuban', 'Tuban'],
    ];

    const masterWarehouses = [
        { id: 1, name: 'SO Karangpilang', branch: 'Lamongan' },
        { id: 2, name: 'SO Gresik', branch: 'Lamongan' },
        { id: 3, name: 'SO Lamongan', branch: 'Lamongan' },
        { id: 5, name: 'SO Tuban', branch: 'Lamongan' },
    ];

    describe('normalizeWarehouseKey', () => {
        it('normalizes strings by trimming, lowercasing, and stripping internal whitespace', () => {
            expect(normalizeWarehouseKey('SO Karang Pilang')).toBe('sokarangpilang');
            expect(normalizeWarehouseKey('SO Karangpilang')).toBe('sokarangpilang');
            expect(normalizeWarehouseKey('  SO   Karang   Pilang  ')).toBe('sokarangpilang');
            expect(normalizeWarehouseKey('so karang pilang')).toBe('sokarangpilang');
            expect(normalizeWarehouseKey('SO Gresik')).toBe('sogresik');
        });

        it('returns empty string for null, undefined, or empty strings', () => {
            expect(normalizeWarehouseKey(null)).toBe('');
            expect(normalizeWarehouseKey(undefined)).toBe('');
            expect(normalizeWarehouseKey('')).toBe('');
            expect(normalizeWarehouseKey('   ')).toBe('');
        });
    });

    describe('isMasterWarehouse', () => {
        it('validates against DB-supplied master warehouse list instead of hardcoded arrays', () => {
            expect(isMasterWarehouse('SO Karang Pilang', masterWarehouses)).toBe(true);
            expect(isMasterWarehouse('SO Gresik', masterWarehouses)).toBe(true);
            expect(isMasterWarehouse('SO Lakarsantri', masterWarehouses)).toBe(false);
            expect(isMasterWarehouse('SO Gresik')).toBe(false);
            expect(isMasterWarehouse(null, masterWarehouses)).toBe(false);
        });
    });

    describe('toCanonicalWarehouseName', () => {
        it('resolves aliases to canonical name when DB masterWarehouses list is provided', () => {
            expect(toCanonicalWarehouseName('SO Karang Pilang', masterWarehouses)).toBe(
                'SO Karangpilang'
            );
            expect(toCanonicalWarehouseName('so gresik', masterWarehouses)).toBe('SO Gresik');
        });

        it('trims warehouse names cleanly when no master list is supplied', () => {
            expect(toCanonicalWarehouseName('SO Gresik')).toBe('SO Gresik');
            expect(toCanonicalWarehouseName('  SO Lamongan  ')).toBe('SO Lamongan');
            expect(toCanonicalWarehouseName('SO Tuban')).toBe('SO Tuban');
        });

        it('handles null, undefined, and empty string safely', () => {
            expect(toCanonicalWarehouseName(null)).toBe('');
            expect(toCanonicalWarehouseName(undefined)).toBe('');
            expect(toCanonicalWarehouseName('')).toBe('');
        });
    });

    describe('isSameWarehouse', () => {
        it('identifies "SO Karang Pilang" and "SO Karangpilang" as the same warehouse', () => {
            expect(isSameWarehouse('SO Karang Pilang', 'SO Karangpilang')).toBe(true);
            expect(isSameWarehouse('SO Karangpilang', 'SO Karang Pilang')).toBe(true);
            expect(isSameWarehouse('so karang pilang', 'SO Karangpilang')).toBe(true);
            expect(isSameWarehouse('SO  Karang  Pilang', 'so karangpilang')).toBe(true);
        });

        it('returns true for matching standard warehouse names regardless of casing or extra spaces', () => {
            expect(isSameWarehouse('SO Gresik', 'so gresik')).toBe(true);
            expect(isSameWarehouse('  SO Tuban  ', 'SO Tuban')).toBe(true);
        });

        it('returns false for different warehouses', () => {
            expect(isSameWarehouse('SO Karangpilang', 'SO Gresik')).toBe(false);
            expect(isSameWarehouse('SO Karang Pilang', 'SO Lamongan')).toBe(false);
            expect(isSameWarehouse('SO Bojonegoro', 'SO Tuban')).toBe(false);
        });

        it('returns false when either argument is null, undefined, or empty', () => {
            expect(isSameWarehouse(null, 'SO Karangpilang')).toBe(false);
            expect(isSameWarehouse('SO Karangpilang', undefined)).toBe(false);
            expect(isSameWarehouse(null, null)).toBe(false);
            expect(isSameWarehouse('', '')).toBe(false);
        });
    });

    describe('expandWarehouseAliases', () => {
        it('expands single string "SO Karangpilang" using DB-provided alias groups', () => {
            const result = expandWarehouseAliases('SO Karangpilang', dbAliasGroups);
            expect(result).toContain('SO Karangpilang');
            expect(result).toContain('SO Karang Pilang');
            expect(result.length).toBe(2);
        });

        it('expands single string "SO Karang Pilang" using DB-provided alias groups', () => {
            const result = expandWarehouseAliases('SO Karang Pilang', dbAliasGroups);
            expect(result).toContain('SO Karangpilang');
            expect(result).toContain('SO Karang Pilang');
            expect(result.length).toBe(2);
        });

        it('expands an array of warehouse names using DB alias groups', () => {
            const input = ['SO Gresik', 'SO Karangpilang', 'SO Tuban'];
            const result = expandWarehouseAliases(input, dbAliasGroups);

            expect(result).toContain('SO Gresik');
            expect(result).toContain('Gresik');
            expect(result).toContain('SO Tuban');
            expect(result).toContain('Tuban');
            expect(result).toContain('SO Karangpilang');
            expect(result).toContain('SO Karang Pilang');
            expect(result.length).toBe(6);
        });

        it('deduplicates input names cleanly when no DB alias groups are passed', () => {
            const result = expandWarehouseAliases(['SO Gresik', 'SO Gresik']);
            expect(result).toEqual(['SO Gresik']);
        });

        it('filters out "all", empty strings, null, and undefined', () => {
            expect(expandWarehouseAliases('all', dbAliasGroups)).toEqual([]);
            expect(expandWarehouseAliases(['all', ''], dbAliasGroups)).toEqual([]);
            expect(expandWarehouseAliases(null, dbAliasGroups)).toEqual([]);
            expect(expandWarehouseAliases(undefined, dbAliasGroups)).toEqual([]);
            expect(expandWarehouseAliases([], dbAliasGroups)).toEqual([]);
        });
    });

    describe('findMatchingMasterWarehouse', () => {
        it('matches scraper warehouse "SO Karang Pilang" to master item "SO Karangpilang"', () => {
            const match = findMatchingMasterWarehouse('SO Karang Pilang', masterWarehouses);
            expect(match).toBeDefined();
            expect(match?.id).toBe(1);
            expect(match?.name).toBe('SO Karangpilang');
        });

        it('matches master warehouse name "SO Karangpilang" directly', () => {
            const match = findMatchingMasterWarehouse('SO Karangpilang', masterWarehouses);
            expect(match).toBeDefined();
            expect(match?.id).toBe(1);
        });

        it('matches other warehouses case-insensitively with space tolerance', () => {
            const match = findMatchingMasterWarehouse('so gresik', masterWarehouses);
            expect(match).toBeDefined();
            expect(match?.id).toBe(2);
        });

        it('returns undefined if warehouse is not found', () => {
            const match = findMatchingMasterWarehouse('SO Unknown', masterWarehouses);
            expect(match).toBeUndefined();
        });

        it('returns undefined for null or undefined input', () => {
            expect(findMatchingMasterWarehouse(null, masterWarehouses)).toBeUndefined();
            expect(findMatchingMasterWarehouse(undefined, masterWarehouses)).toBeUndefined();
        });
    });

    describe('warehouse-alias.server (DB-backed lookup)', () => {
        it('loads aliases from PostgreSQL and expands/canonicalizes without hardcoded lists', async () => {
            masterDataLru.clear();
            mockPoolQuery.mockResolvedValueOnce({
                rows: [
                    {
                        warehouse_id: 1,
                        master_name: 'SO Karangpilang',
                        alias_name: 'SO Karang Pilang',
                    },
                    { warehouse_id: 1, master_name: 'SO Karangpilang', alias_name: 'Karangpilang' },
                    { warehouse_id: 2, master_name: 'SO Gresik', alias_name: 'Gresik' },
                ],
            });

            const dir = await getWarehouseAliasDirectory();
            expect(canonicalizeWarehouseWithDirectory('SO Karang Pilang', dir)).toBe(
                'SO Karangpilang'
            );
            expect(await getMasterWarehouseAliasNames()).toEqual(
                expect.arrayContaining([
                    'SO Karangpilang',
                    'SO Karang Pilang',
                    'SO Gresik',
                    'Gresik',
                ])
            );
            expect(await expandWarehouseAliasesFromDb('Karangpilang')).toEqual(
                expect.arrayContaining(['SO Karangpilang', 'SO Karang Pilang', 'Karangpilang'])
            );
        });
    });
});
