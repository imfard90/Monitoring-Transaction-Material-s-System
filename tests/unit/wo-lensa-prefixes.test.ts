import { describe, expect, it } from 'vitest';
import { getWOPrefixes } from '@/lib/lensa-scraper/lensa-wo-helpers';

describe('WO Lensa Scraper — Prefix patterns', () => {
    it('generates data-driven static and dynamic prefixes for a single target month', () => {
        const testDate = new Date(2026, 9, 1); // 2026-10-01
        const prefixes = getWOPrefixes(testDate, testDate);

        expect(prefixes).toContain('INC');
        expect(prefixes).toContain('SC');
        expect(prefixes).toContain('PDA');
        expect(prefixes).toContain('LP');
        expect(prefixes).toContain('TIF');
        expect(prefixes).toContain('1-1');
        expect(prefixes).toContain('AOb0');
        expect(prefixes).toContain('801Mg');
        // Hindari substring '1-' karena memicu false-match pada akhiran *1-AO* / *1-PDA*
        expect(prefixes).not.toContain('1-');
        expect(prefixes).toContain('2610');
        expect(prefixes).toContain('DGPS2610');
        expect(prefixes).toContain('FMC2610');
        expect(prefixes).toContain('AOi42610');
        expect(prefixes).toContain('AOk42610');
    });

    it('generates dynamic multi-month range when cutoff date is in the past', () => {
        const cutoffDate = new Date(2026, 9, 1); // October 2026
        const now = new Date(2026, 10, 9); // November 2026
        const prefixes = getWOPrefixes(cutoffDate, now);

        // Harus mencakup kedua bulan (2610 dan 2611)
        expect(prefixes).toContain('2610');
        expect(prefixes).toContain('DGPS2610');
        expect(prefixes).toContain('FMC2610');
        expect(prefixes).toContain('2611');
        expect(prefixes).toContain('DGPS2611');
        expect(prefixes).toContain('FMC2611');
        expect(prefixes).toContain('AOi42611');
        expect(prefixes).toContain('AOk42611');
    });

    it('generates correct yyMM for different months and future years', () => {
        const test2027 = new Date(2027, 0, 1);
        const prefixes = getWOPrefixes(test2027, test2027);

        expect(prefixes).toContain('INC');
        expect(prefixes).toContain('SC');
        expect(prefixes).toContain('PDA');
        expect(prefixes).toContain('LP');
        expect(prefixes).toContain('2701');
        expect(prefixes).toContain('DGPS2701');
        expect(prefixes).toContain('FMC2701');
    });

    it('applies December week-year rollover and next-month lookahead strictly from day 25', () => {
        const cutoffDate = new Date(2026, 9, 1);

        const dec24 = getWOPrefixes(cutoffDate, new Date(2026, 11, 24));
        expect(dec24).toContain('2612');
        expect(dec24).not.toContain('2712');
        expect(dec24).not.toContain('2701');

        const dec25 = getWOPrefixes(cutoffDate, new Date(2026, 11, 25));
        expect(dec25).toContain('2712');
        expect(dec25).toContain('AOi42712');
        expect(dec25).toContain('AOk42712');
        expect(dec25).toContain('2701');

        const lateDec2026 = getWOPrefixes(cutoffDate, new Date(2026, 11, 30));
        expect(lateDec2026).toContain('2612');
        expect(lateDec2026).toContain('2712');
        expect(lateDec2026).toContain('AOi42712');
        expect(lateDec2026).toContain('AOk42712');
        expect(lateDec2026).toContain('2701');
        expect(lateDec2026).toContain('DGPS2701');
        expect(lateDec2026).toContain('FMC2701');
        expect(lateDec2026).toContain('AOi42701');
        expect(lateDec2026).toContain('AOk42701');
    });

    it('preserves 2712 rollover across Dec 31 -> Jan 1 and when CUTOFF_MONTH starts in Jan 2027', () => {
        const cutoff2026 = new Date(2026, 9, 1);
        const dec31 = getWOPrefixes(cutoff2026, new Date(2026, 11, 31));
        const jan1 = getWOPrefixes(cutoff2026, new Date(2027, 0, 1));
        for (const p of ['2612', '2712', 'AOi42712', 'AOk42712', '2701', 'DGPS2701']) {
            expect(dec31).toContain(p);
            expect(jan1).toContain(p);
        }

        // CUTOFF_MONTH=2027-01 tetap menyertakan carryover 2712 untuk WO akhir Des yang masuk awal Jan
        const janCutoff = getWOPrefixes(new Date(2027, 0, 1), new Date(2027, 0, 5));
        expect(janCutoff).toContain('2712');
        expect(janCutoff).toContain('AOi42712');
        expect(janCutoff).toContain('AOk42712');
        expect(janCutoff).toContain('2701');
    });

    it('crosses cleanly from 2026 into 2027 and handles late Dec 2027 rollover (2812 / 2801)', () => {
        const cutoff2026 = new Date(2026, 9, 1);
        const feb2027 = new Date(2027, 1, 10);
        const crossYear = getWOPrefixes(cutoff2026, feb2027);

        for (const ym of ['2610', '2611', '2612', '2712', '2701', '2702']) {
            expect(crossYear).toContain(ym);
        }

        const lateDec2027 = new Date(2027, 11, 27); // 2027-12-27
        const rollover2027 = getWOPrefixes(new Date(2027, 0, 1), lateDec2027);

        expect(rollover2027).toContain('2712');
        expect(rollover2027).toContain('2812');
        expect(rollover2027).toContain('AOi42812');
        expect(rollover2027).toContain('AOk42812');
        expect(rollover2027).toContain('2801');
        expect(rollover2027).toContain('DGPS2801');
        expect(rollover2027).toContain('AOi42801');
    });

    it('does not overshoot nextMonth when cutoffDate is ahead of referenceDate', () => {
        const futureCutoff = new Date(2027, 0, 1);
        const dec29 = new Date(2026, 11, 29);
        const prefixes = getWOPrefixes(futureCutoff, dec29);

        expect(prefixes).toContain('2701');
        expect(prefixes).toContain('2712');
        expect(prefixes).not.toContain('2702');
    });
});
