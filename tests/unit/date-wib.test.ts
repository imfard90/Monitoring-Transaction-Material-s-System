import { describe, expect, it } from 'vitest';
import {
    formatWibTimestamp,
    getWibDayBounds,
    getWibMonthBounds,
    parseFilterDateParam,
    toWibDateString,
} from '@/lib/date-wib';

describe('date-wib utilities', () => {
    it('converts UTC timestamp around midnight WIB without shifting day', () => {
        // 2026-12-15T17:00:00.000Z == 2026-12-16 00:00:00 WIB
        expect(toWibDateString('2026-12-15T17:00:00.000Z')).toBe('2026-12-16');
        // 2026-12-15T16:59:59.000Z == 2026-12-15 23:59:59 WIB
        expect(toWibDateString('2026-12-15T16:59:59.000Z')).toBe('2026-12-15');
        expect(toWibDateString('2026-12-16')).toBe('2026-12-16');
        expect(toWibDateString('')).toBeNull();
        expect(toWibDateString('invalid-date')).toBeNull();
    });

    it('builds exact WIB day bounds regardless of runtime timezone', () => {
        const bounds = getWibDayBounds('2026-12-16');
        expect(bounds).not.toBeNull();
        expect(bounds?.start.toISOString()).toBe('2026-12-15T17:00:00.000Z');
        expect(bounds?.end.toISOString()).toBe('2026-12-16T16:59:59.999Z');

        const isoBounds = getWibDayBounds('2026-12-15T17:00:00.000Z');
        expect(isoBounds?.start.toISOString()).toBe('2026-12-15T17:00:00.000Z');
        expect(isoBounds?.end.toISOString()).toBe('2026-12-16T16:59:59.999Z');
    });

    it('builds exact WIB month bounds including leap year February', () => {
        const dec = getWibMonthBounds(12, 2026);
        expect(dec.start.toISOString()).toBe('2026-11-30T17:00:00.000Z');
        expect(dec.end.toISOString()).toBe('2026-12-31T16:59:59.999Z');

        const febLeap = getWibMonthBounds(2, 2024);
        expect(febLeap.start.toISOString()).toBe('2024-01-31T17:00:00.000Z');
        expect(febLeap.end.toISOString()).toBe('2024-02-29T16:59:59.999Z');
    });

    it('formats timestamps in Asia/Jakarta time', () => {
        expect(formatWibTimestamp('2026-12-21T12:15:39.896Z')).toBe('2026-12-21 19:15:39');
        expect(formatWibTimestamp(null)).toBe('-');
    });

    it('parses YYYY-MM-DD params cleanly into local calendar dates', () => {
        const parsed = parseFilterDateParam('2026-12-16');
        expect(parsed).toBeInstanceOf(Date);
        expect(parsed?.getFullYear()).toBe(2026);
        expect(parsed?.getMonth()).toBe(11);
        expect(parsed?.getDate()).toBe(16);
    });
});
