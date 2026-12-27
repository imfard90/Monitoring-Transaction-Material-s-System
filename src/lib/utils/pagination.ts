export interface PaginationParseOptions {
    defaultPage?: number;
    defaultPageSize?: number;
    minPageSize?: number;
    maxPageSize?: number;
}

/**
 * Safely parses `page` and `pageSize` URL/input parameters into bounded integers
 * so malformed strings like `?page=abc` never produce `NaN` SQL `OFFSET`/`LIMIT`.
 */
export function parsePaginationParams(
    rawPage?: string | number | null,
    rawPageSize?: string | number | null,
    options?: PaginationParseOptions
): { page: number; pageSize: number; offset: number } {
    const defaultPage = options?.defaultPage ?? 1;
    const defaultPageSize = options?.defaultPageSize ?? 20;
    const minPageSize = options?.minPageSize ?? 10;
    const maxPageSize = options?.maxPageSize ?? 100;

    const parsedPage =
        typeof rawPage === 'number' ? rawPage : Number.parseInt(String(rawPage ?? defaultPage), 10);
    const page = Number.isFinite(parsedPage) ? Math.max(1, Math.trunc(parsedPage)) : defaultPage;

    const parsedSize =
        typeof rawPageSize === 'number'
            ? rawPageSize
            : Number.parseInt(String(rawPageSize ?? defaultPageSize), 10);
    const pageSize = Number.isFinite(parsedSize)
        ? Math.min(maxPageSize, Math.max(minPageSize, Math.trunc(parsedSize)))
        : defaultPageSize;

    return {
        page,
        pageSize,
        offset: (page - 1) * pageSize,
    };
}
