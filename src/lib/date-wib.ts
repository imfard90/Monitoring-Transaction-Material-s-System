/**
 * Helper zona waktu WIB (Asia/Jakarta, UTC+07:00) untuk batas filter dan ekspor laporan.
 * Menghindari pergeseran tanggal ketika runtime server berjalan di UTC.
 */

const WIB_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
});

const WIB_DATETIME_FORMATTER = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
});

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Mengonversi input Date atau string tanggal ke format kalender `YYYY-MM-DD` (WIB).
 */
export function toWibDateString(input: string | Date | null | undefined): string | null {
    if (!input) return null;
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (!trimmed) return null;
        if (YMD_RE.test(trimmed)) return trimmed;
    }
    const d = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(d.getTime())) return null;
    return WIB_DATE_FORMATTER.format(d);
}

/**
 * Menghasilkan batas awal (00:00:00.000+07:00) dan akhir (23:59:59.999+07:00)
 * hari kalender WIB untuk suatu input tanggal.
 */
export function getWibDayBounds(
    input: string | Date | null | undefined
): { start: Date; end: Date } | null {
    const ymd = toWibDateString(input);
    if (!ymd) return null;
    return {
        start: new Date(`${ymd}T00:00:00.000+07:00`),
        end: new Date(`${ymd}T23:59:59.999+07:00`),
    };
}

/**
 * Menghasilkan batas awal dan akhir bulan kalender dalam zona waktu WIB (UTC+07:00).
 */
export function getWibMonthBounds(month: number, year: number): { start: Date; end: Date } {
    const mm = String(month).padStart(2, '0');
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const dd = String(lastDay).padStart(2, '0');
    return {
        start: new Date(`${year}-${mm}-01T00:00:00.000+07:00`),
        end: new Date(`${year}-${mm}-${dd}T23:59:59.999+07:00`),
    };
}

/**
 * Memformat timestamp ke `YYYY-MM-DD HH:mm:ss` dalam zona waktu WIB.
 */
export function formatWibTimestamp(input: string | Date | null | undefined): string {
    if (!input) return '-';
    const d = input instanceof Date ? input : new Date(input);
    if (Number.isNaN(d.getTime())) return '-';
    return WIB_DATETIME_FORMATTER.format(d);
}

/**
 * Mem-parse parameter tanggal URL (`YYYY-MM-DD` atau ISO) menjadi Date lokal kalender
 * untuk state DateRangePicker tanpa pergeseran hari lintas zona waktu.
 */
export function parseFilterDateParam(input: string | undefined): Date | undefined {
    if (!input) return undefined;
    const trimmed = input.trim();
    const ymdMatch = YMD_RE.exec(trimmed);
    if (ymdMatch) {
        const [, yearStr, monthStr, dayStr] = ymdMatch;
        return new Date(Number(yearStr), Number(monthStr) - 1, Number(dayStr));
    }
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}
