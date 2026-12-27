import { describe, expect, it } from 'vitest';
import { parsePaginationParams } from '@/lib/utils/pagination';

describe('parsePaginationParams', () => {
    it('returns default page=1, pageSize=20, offset=0 when inputs missing', () => {
        expect(parsePaginationParams(undefined, undefined)).toEqual({
            page: 1,
            pageSize: 20,
            offset: 0,
        });
    });

    it('falls back safely when malformed NaN / non-numeric inputs are passed', () => {
        expect(parsePaginationParams('abc', 'xyz')).toEqual({
            page: 1,
            pageSize: 20,
            offset: 0,
        });
        expect(parsePaginationParams(Number.NaN, Number.POSITIVE_INFINITY)).toEqual({
            page: 1,
            pageSize: 20,
            offset: 0,
        });
    });

    it('clamps out-of-range page and pageSize cleanly', () => {
        expect(parsePaginationParams('-5', '500')).toEqual({
            page: 1,
            pageSize: 100,
            offset: 0,
        });
        expect(parsePaginationParams('3', '2')).toEqual({
            page: 3,
            pageSize: 10,
            offset: 20,
        });
    });
});
