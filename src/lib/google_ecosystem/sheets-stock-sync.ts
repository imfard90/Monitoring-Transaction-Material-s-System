import fs from 'node:fs';
import path from 'node:path';
import { google } from 'googleapis';
import { otherStockLru } from '@/lib/cache/lru-cache';
import { createGoogleSheetsAuth } from '@/lib/google_ecosystem/google-sheets-api';
import { actionLogger } from '@/lib/logger';

// ─── Paths ────────────────────────────────────────────────────────────────────

const DATA_DIR = path.resolve(process.cwd(), 'data');
const CACHE_FILE = path.join(DATA_DIR, 'other-stock.json');
const CACHE_FILE_TMP = path.join(DATA_DIR, 'other-stock.json.tmp');

// ─── Constants ────────────────────────────────────────────────────────────────

const SPREADSHEET_ID = '1-oFsEmoyLk6VuVxQVKerB6235-kkaXNTndVWkCRAF6c';
export const OTHER_STOCK_SHEET_RANGE = "'DATA KEMARIN'!A1:Z";
export const OTHER_STOCK_SYNC_LOCK_KEY = 'lock:other_stock_sync';
export const OTHER_STOCK_SYNC_LOCK_TTL_SECONDS = 10 * 60;

// ─── Types ────────────────────────────────────────────────────────────────────

export interface OtherStockItem {
    regional: string;
    branch: string;
    gudang: string;
    materialCode: string;
    materialName: string;
    stockH1: number;
}

export interface OtherStockCache {
    syncedAt: string;
    rowCount: number;
    items: OtherStockItem[];
}

// ─── In-Memory Cache (LRU) ───────────────────────────────────────────────────

const OTHER_STOCK_LRU_KEY = 'other-stock-data';

/**
 * Invalidate the in-memory cache so the next read picks up the fresh file.
 * Called automatically after a successful sync.
 */
function invalidateMemCache(): void {
    otherStockLru.delete(OTHER_STOCK_LRU_KEY);
}

// ─── File I/O ─────────────────────────────────────────────────────────────────

/**
 * Read the cache from disk. Returns null if the file does not exist or is
 * unreadable; never throws.
 */
function readCacheFile(): OtherStockCache | null {
    try {
        const raw = fs.readFileSync(CACHE_FILE, 'utf-8');
        return JSON.parse(raw) as OtherStockCache;
    } catch {
        return null;
    }
}

/**
 * Write cache to disk atomically: write to a .tmp file first, then rename.
 * This prevents partial reads if the process is interrupted mid-write.
 */
function writeCacheFile(cache: OtherStockCache): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE_TMP, JSON.stringify(cache), 'utf-8');
    fs.renameSync(CACHE_FILE_TMP, CACHE_FILE);
}

// ─── Stock value normalization ────────────────────────────────────────────────

/**
 * Normalize a spreadsheet quantity into a number independent of locale-specific
 * thousands/decimal separators. A lone separator followed by three digits is
 * treated as a thousands separator; otherwise it is treated as decimal.
 */
export function normalizeStockQuantity(value: unknown): number | null {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (typeof value !== 'string') return null;

    const cleaned = value.trim().replace(/[\s\u00a0]/g, '');
    if (!/^[+-]?(?:\d+|\d{1,3}(?:[.,]\d{3})+)(?:[.,]\d+)?$/.test(cleaned)) {
        return null;
    }
    if (!/[\d]/.test(cleaned)) return null;

    const lastComma = cleaned.lastIndexOf(',');
    const lastDot = cleaned.lastIndexOf('.');
    let normalized = cleaned;

    if (lastComma >= 0 && lastDot >= 0) {
        const decimalSeparator = lastComma > lastDot ? ',' : '.';
        const thousandsSeparator = decimalSeparator === ',' ? '.' : ',';
        normalized = cleaned.split(thousandsSeparator).join('').replace(decimalSeparator, '.');
    } else {
        const separator = lastComma >= 0 ? ',' : lastDot >= 0 ? '.' : null;
        if (separator) {
            const parts = cleaned.split(separator);
            const isThousandsFormat =
                parts.length > 1 && parts.slice(1).every((part) => part.length === 3);
            normalized = isThousandsFormat ? parts.join('') : cleaned.replace(separator, '.');
        }
    }

    const quantity = Number(normalized);
    return Number.isFinite(quantity) ? quantity : null;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Load the other-warehouse stock cache.
 *
 * Priority:
 *   1. In-memory cache (if within TTL)
 *   2. File on disk (`data/other-stock.json`)
 *   3. null — caller should surface a "data not yet synced" message
 */
export function loadOtherStockCache(): OtherStockCache | null {
    // 1. In-memory LRU Cache
    const cached = otherStockLru.get(OTHER_STOCK_LRU_KEY) as OtherStockCache | undefined;
    if (cached) {
        return cached;
    }

    // 2. Disk
    const fromDisk = readCacheFile();
    if (fromDisk !== null) {
        otherStockLru.set(OTHER_STOCK_LRU_KEY, fromDisk);
    }
    return fromDisk;
}

const HEADER_ALIASES = {
    regional: ['REGIONAL', 'REGION'],
    branch: ['BRANCH', 'WH MAIN', 'WITEL LAMA'],
    gudang: ['WH', 'GUDANG'],
    materialCode: ['MATERIAL', 'DESIGNATOR', 'KODE MATERIAL'],
    materialName: ['MATERIAL DESCRIPTION', 'NAMA MATERIAL'],
    qty: ['QTY KEMARIN', 'STOCK H-1', 'QTY'],
} as const;

interface OtherStockColumnIndexes {
    regional: number;
    branch: number;
    gudang: number;
    materialCode: number;
    materialName: number;
    qty: number;
}

function normalizeHeader(value: unknown): string {
    return String(value ?? '')
        .trim()
        .replace(/\s+/g, ' ')
        .toUpperCase();
}

function findColumnIndex(headers: readonly string[], aliases: readonly string[]): number {
    for (const alias of aliases) {
        const idx = headers.indexOf(alias);
        if (idx !== -1) return idx;
    }
    return -1;
}

function resolveOtherStockColumns(headerRow: unknown[]): OtherStockColumnIndexes {
    const headers = headerRow.map(normalizeHeader);
    const columns: OtherStockColumnIndexes = {
        regional: findColumnIndex(headers, HEADER_ALIASES.regional),
        branch: findColumnIndex(headers, HEADER_ALIASES.branch),
        gudang: findColumnIndex(headers, HEADER_ALIASES.gudang),
        materialCode: findColumnIndex(headers, HEADER_ALIASES.materialCode),
        materialName: findColumnIndex(headers, HEADER_ALIASES.materialName),
        qty: findColumnIndex(headers, HEADER_ALIASES.qty),
    };

    const requiredColumns = [
        ['regional', 'REGIONAL'],
        ['branch', 'BRANCH'],
        ['gudang', 'WH'],
        ['materialCode', 'Material'],
        ['qty', 'QTY KEMARIN'],
    ] as const;
    const missing = requiredColumns
        .filter(([key]) => columns[key] === -1)
        .map(([, label]) => label);
    if (missing.length > 0) {
        throw new Error(
            `Header Google Sheets 'DATA KEMARIN' tidak valid — kolom wajib tidak ditemukan: ${missing.join(', ')}`
        );
    }

    return columns;
}

function readTextCell(row: unknown[], index: number, fallback = '-'): string {
    if (index < 0) return fallback;
    const text = String(row[index] ?? '').trim();
    return text || fallback;
}

/**
 * Parse raw rows (including header row 1) from `'DATA KEMARIN'` by header
 * name instead of fixed column letters so inserted columns (e.g. `Owner`
 * before `REGIONAL`) never silently shift values across fields.
 */
export function parseOtherStockRows(rows: unknown[][]): OtherStockItem[] {
    if (rows.length <= 1) return [];

    const cols = resolveOtherStockColumns(rows[0] ?? []);
    const items: OtherStockItem[] = [];

    for (let i = 1; i < rows.length; i++) {
        const row = rows[i];
        if (!row) continue;

        const qty = normalizeStockQuantity(row[cols.qty]);
        if (qty === null) continue;
        // Persist canonical numeric values only; formatted separators never
        // leak into the cache consumed by the modal.
        const cleanQty = Number(qty.toFixed(3));
        if (cleanQty <= 0) continue;

        const materialCode = readTextCell(row, cols.materialCode, '');
        if (!materialCode) continue;

        items.push({
            regional: readTextCell(row, cols.regional),
            branch: readTextCell(row, cols.branch),
            gudang: readTextCell(row, cols.gudang),
            materialCode,
            materialName: readTextCell(row, cols.materialName),
            stockH1: cleanQty,
        });
    }

    return items;
}

/**
 * Pull all rows from the `DATA KEMARIN` tab (header + data rows across `A:Z`),
 * keep only rows where `QTY KEMARIN > 0`, and persist the result to
 * `data/other-stock.json`.
 */
export async function syncOtherStock(): Promise<void> {
    const label = '[SheetsStockSync]';
    actionLogger.info(`${label} Starting sync from Google Sheets…`);

    // Ensure the data directory exists before any file I/O.
    // This is a safety guard for environments where the folder is not
    // pre-created (e.g. fresh deploys without a .gitkeep).
    fs.mkdirSync(DATA_DIR, { recursive: true });

    const credentialPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    if (!credentialPath) {
        const error = new Error('GOOGLE_APPLICATION_CREDENTIALS is not set.');
        actionLogger.error(`${label} GOOGLE_APPLICATION_CREDENTIALS is not set — aborting sync.`);
        throw error;
    }

    try {
        const auth = createGoogleSheetsAuth([
            'https://www.googleapis.com/auth/spreadsheets.readonly',
        ]);

        const sheets = google.sheets({ version: 'v4', auth });

        const response = await sheets.spreadsheets.values.get({
            spreadsheetId: SPREADSHEET_ID,
            range: OTHER_STOCK_SHEET_RANGE,
            valueRenderOption: 'FORMATTED_VALUE',
            majorDimension: 'ROWS',
        });

        const rows = response.data.values ?? [];
        actionLogger.info(`${label} Fetched ${rows.length} raw rows from Sheets.`);

        const items = parseOtherStockRows(rows);

        const cache: OtherStockCache = {
            syncedAt: new Date().toISOString(),
            rowCount: items.length,
            items,
        };

        writeCacheFile(cache);
        invalidateMemCache();

        actionLogger.info(
            `${label} Sync complete — ${items.length} items with qty > 0 written to ${CACHE_FILE}`
        );
    } catch (error) {
        actionLogger.error(
            `${label} Sync failed:`,
            error instanceof Error ? error : new Error(String(error))
        );
        // Rethrow so callers (startup retry, manual trigger) can react.
        // Cron call sites must catch() to keep the scheduler alive.
        throw error;
    }
}
