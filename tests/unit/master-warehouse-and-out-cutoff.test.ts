import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/redis', () => ({
    redis: {
        get: vi.fn(),
        set: vi.fn(),
    },
}));

import {
    allBeforeCutoffOut,
    isBeforeCutoffOut,
    isWithinCutoffOut,
} from '@/lib/lensa-scraper/lensa-out-scraper';
import { isMasterWarehouse } from '@/lib/warehouse-helper';

const dbMasterWarehouses = [
    { name: 'SO Karangpilang' },
    { name: 'SO Gresik' },
    { name: 'SO Lamongan' },
    { name: 'SO Bojonegoro' },
    { name: 'SO Tuban' },
    { name: 'Sby Kebalen' },
    { name: 'Vendors' },
];

describe('Master Warehouse Validation (DB-Driven)', () => {
    it('approves all official master warehouses and whitespace aliases when provided by DB list', () => {
        expect(isMasterWarehouse('SO Karangpilang', dbMasterWarehouses)).toBe(true);
        expect(isMasterWarehouse('SO Karang Pilang', dbMasterWarehouses)).toBe(true);
        expect(isMasterWarehouse('SO Gresik', dbMasterWarehouses)).toBe(true);
        expect(isMasterWarehouse('SO Lamongan', dbMasterWarehouses)).toBe(true);
        expect(isMasterWarehouse('SO Bojonegoro', dbMasterWarehouses)).toBe(true);
        expect(isMasterWarehouse('SO Tuban', dbMasterWarehouses)).toBe(true);
        expect(isMasterWarehouse('Sby Kebalen', dbMasterWarehouses)).toBe(true);
        expect(isMasterWarehouse('Vendors', dbMasterWarehouses)).toBe(true);

        // Case insensitive and whitespace tolerant
        expect(isMasterWarehouse('so gresik', dbMasterWarehouses)).toBe(true);
        expect(isMasterWarehouse('  SO TUBAN  ', dbMasterWarehouses)).toBe(true);
    });

    it('rejects unmanaged and unauthorized external warehouses like Lakarsantri', () => {
        expect(isMasterWarehouse('SO Lakarsantri', dbMasterWarehouses)).toBe(false);
        expect(isMasterWarehouse('Lakarsantri', dbMasterWarehouses)).toBe(false);
        expect(isMasterWarehouse('Gudang Antah Berantah', dbMasterWarehouses)).toBe(false);
        expect(isMasterWarehouse(null, dbMasterWarehouses)).toBe(false);
        expect(isMasterWarehouse(undefined, dbMasterWarehouses)).toBe(false);
        expect(isMasterWarehouse('', dbMasterWarehouses)).toBe(false);
    });

    it('returns false when no DB master warehouse list is supplied (no hardcoded fallback)', () => {
        expect(isMasterWarehouse('SO Gresik')).toBe(false);
        expect(isMasterWarehouse('SO Gresik', [])).toBe(false);
    });
});

describe('Out Lensa Cutoff Date Validation (October 2026 Floor)', () => {
    it('allows dates within October 2026 and after', () => {
        expect(isWithinCutoffOut('2026-10-01')).toBe(true);
        expect(isWithinCutoffOut('2026-10-15 14:30:00')).toBe(true);
        expect(isWithinCutoffOut('2026-11-09')).toBe(true);
        expect(isWithinCutoffOut('01/10/2026')).toBe(true); // dd/MM/yyyy fallback
    });

    it('filters out dates before October 2026', () => {
        expect(isWithinCutoffOut('2026-09-30 23:59:59')).toBe(false);
        expect(isWithinCutoffOut('2026-09-01')).toBe(false);
        expect(isWithinCutoffOut('2026-08-15')).toBe(false);
        expect(isWithinCutoffOut(null)).toBe(false);
    });

    it('correctly reports isBeforeCutoffOut', () => {
        expect(isBeforeCutoffOut('2026-09-30')).toBe(true);
        expect(isBeforeCutoffOut('2026-10-01')).toBe(false);
        expect(isBeforeCutoffOut(null)).toBe(true);
    });

    it('correctly evaluates allBeforeCutoffOut across batches', () => {
        const oldBatch = [{ tgl_entry: '2026-09-28' }, { tgl_entry: '2026-09-29' }];
        expect(allBeforeCutoffOut(oldBatch)).toBe(true);

        const mixedBatch = [{ tgl_entry: '2026-09-28' }, { tgl_entry: '2026-10-02' }];
        expect(allBeforeCutoffOut(mixedBatch)).toBe(false);

        expect(allBeforeCutoffOut([])).toBe(true);
    });
});
