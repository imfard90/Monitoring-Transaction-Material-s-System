import { format, parse } from 'date-fns';
import { actionLogger } from '@/lib/logger';

/**
 * Mem-parse string tanggal format Lensa (dd/MM/yyyy) ke Date objek.
 * Pure utility function tanpa dependency browser atau redis.
 */
export function parseLensaDate(dateStr: string | null | undefined): Date | null {
    if (!dateStr) return null;
    try {
        const parsed = parse(dateStr.split(' ')[0], 'dd/MM/yyyy', new Date());
        if (Number.isNaN(parsed.getTime())) return null;
        return parsed;
    } catch (_e) {
        return null;
    }
}

// Cutoff: CUTOFF_MONTH env (YYYY-MM) atau default '2026-10' (bulan 10).
export const CUTOFF_MONTH_RAW = process.env.CUTOFF_MONTH || '2026-10';
const CUTOFF_MONTH_MATCH = /^(\d{4})-(\d{2})$/.exec(CUTOFF_MONTH_RAW);
if (!CUTOFF_MONTH_MATCH) {
    throw new Error(
        `CUTOFF_MONTH="${CUTOFF_MONTH_RAW}" invalid. Expected format: YYYY-MM (e.g. 2026-10)`
    );
}
export const CUTOFF_YEAR = parseInt(CUTOFF_MONTH_MATCH[1], 10);
export const CUTOFF_MONTH = parseInt(CUTOFF_MONTH_MATCH[2], 10);
export const CUTOFF_DATE = new Date(CUTOFF_YEAR, CUTOFF_MONTH - 1, 1);

/**
 * Mengecek apakah tanggal Lensa berada pada atau setelah CUTOFF_DATE.
 * Cutoff berfungsi sebagai batas bawah (floor): data transaksi dari bulan cutoff
 * sampai bulan berjalan saat ini tetap di-scrape, sedangkan bulan sebelumnya diabaikan.
 */
export function isWithinCutoff(
    dateStr: string | null | undefined,
    cutoffDate: Date = CUTOFF_DATE
): boolean {
    const d = parseLensaDate(dateStr);
    if (!d) return false;
    return d >= cutoffDate;
}

export function isBeforeCutoff(
    dateStr: string | null | undefined,
    cutoffDate: Date = CUTOFF_DATE
): boolean {
    const d = parseLensaDate(dateStr);
    if (!d) return true;
    return d < cutoffDate;
}

export function allBeforeCutoff(
    items: Array<Record<string, unknown>>,
    cutoffDate: Date = CUTOFF_DATE
): boolean {
    if (items.length === 0) return true;
    return items.every((item) =>
        isBeforeCutoff(item.tanggal_update?.toString() || null, cutoffDate)
    );
}

/**
 * Mengecek apakah nomor WO Lensa berstatus REJECTED.
 * Lensa menambahkan suffix/tag "-REJECTED-" pada nomor WO yang ditolak.
 */
export function isRejectedWONumber(woNumber?: string | null): boolean {
    if (!woNumber) return false;
    return woNumber.toUpperCase().includes('REJECTED');
}

function addMonthlyWOPrefixes(prefixes: Set<string>, ym: string): void {
    prefixes.add(ym); // Pencarian broad: menjaring seluruh jenis tiket (DGPS, FMC, AOi, AOk, AOs, AOb, PDAk, dll)
    prefixes.add(`DGPS${ym}`);
    prefixes.add(`FMC${ym}`);
    prefixes.add(`AOi4${ym}`);
    prefixes.add(`AOk4${ym}`);
}

function addYearEndRolloverSuffixes(prefixes: Set<string>, targetYy: string): void {
    // Sistem hulu Telkom/Lensa kerap melompatkan week-year `YYYY` pada suffix -AO* sejak ~26-31 Des
    // (misal `2712` pada akhir Des 2026, `2812` pada akhir Des 2027).
    const rolloverYm = `${targetYy}12`;
    prefixes.add(rolloverYm);
    prefixes.add(`AOi4${rolloverYm}`);
    prefixes.add(`AOk4${rolloverYm}`);
}

/**
 * Menghasilkan daftar prefix WO yang dicari pada Lensa berdasarkan pola data aktual
 * dan antisipasi pergantian tahun (2026 → 2027+).
 * - Prefiks statis: 'INC', 'SC', 'PDA', 'LP' (format ddMMyyyy-AOs3/AOi1), 'TIF', '1-1' (MYIR 1-10x..1-19x), 'AOb0', '801Mg'
 * - Rentang bulanan dinamis (yyMM) dari cutoffDate hingga referenceDate
 * - Rollover week-year akhir Desember (tgl >= 25 atau pasca-Des, serta carryover saat cutoff dimulai Jan)
 * - Lookahead bulan berikutnya saat tanggal >= 25 (mengatasi selisih UTC vs WIB saat tgl 1 dini hari & Tahun Baru)
 */
export function getWOPrefixes(cutoffDate: Date = CUTOFF_DATE, referenceDate?: Date): string[] {
    const prefixes = new Set<string>();

    // 1. Prefiks tiket statis umum + varian non-yyMM bervolume aman (terverifikasi dari data produksi)
    prefixes.add('INC');
    prefixes.add('SC');
    prefixes.add('PDA');
    prefixes.add('LP');
    prefixes.add('TIF');
    prefixes.add('1-1');
    prefixes.add('AOb0');
    prefixes.add('801Mg');

    // 2. Daftar bulan dinamis dari cutoffDate hingga bulan berjalan
    const start = new Date(cutoffDate.getFullYear(), cutoffDate.getMonth(), 1);
    const endRef = referenceDate ?? new Date();
    const end = start > endRef ? start : new Date(endRef.getFullYear(), endRef.getMonth(), 1);

    // Jika cutoff dimulai Januari (misal CUTOFF_MONTH=2027-01), pertahankan rollover `yy12` tahun baru
    // agar WO akhir Desember yang tanggal_update-nya masuk awal Januari tetap terjaring.
    if (start.getMonth() === 0) {
        addYearEndRolloverSuffixes(prefixes, format(start, 'yy'));
    }

    const current = new Date(start);
    while (current <= end) {
        addMonthlyWOPrefixes(prefixes, format(current, 'yyMM'));

        const isPastDecember = current.getFullYear() < end.getFullYear();
        const isLateDecemberNow =
            current.getFullYear() === end.getFullYear() &&
            endRef >= start &&
            endRef.getDate() >= 25;
        if (current.getMonth() === 11 && (isPastDecember || isLateDecemberNow)) {
            const nextYy = String((current.getFullYear() + 1) % 100).padStart(2, '0');
            addYearEndRolloverSuffixes(prefixes, nextYy);
        }

        current.setMonth(current.getMonth() + 1);
    }

    // 3. Lookahead bulan berikutnya pada tgl >= 25 (termasuk antisipasi 2701 di akhir Des 2026 & 2801 di akhir Des 2027)
    if (endRef >= start && endRef.getDate() >= 25) {
        const nextMonth = new Date(end.getFullYear(), end.getMonth() + 1, 1);
        addMonthlyWOPrefixes(prefixes, format(nextMonth, 'yyMM'));
    }

    return Array.from(prefixes);
}

/**
 * Memilih kandidat WO terbaik dari hasil array Lensa.
 *
 * Logika pemilihan bertingkat:
 * 1. Jika ada beberapa item dan terdapat campuran item valid & REJECTED,
 *    prioritaskan item yang TIDAK REJECTED (karena Lensa sering menempatkan
 *    rejection baru di urutan teratas walaupun WO aslinya valid).
 * 2. Cocokkan exact match (pemakaian_id atau wo_number).
 * 3. Jika tidak ada exact match, cari substring/partial match.
 * 4. Jika masih tidak ada, ambil item pertama dari kelompok non-rejected.
 * 5. Hanya jika SELURUH item berstatus REJECTED, kembalikan item rejected (agar downstream dapat mengenali penolakan).
 */
export function selectBestCandidateWOLensaHeader(
    items: Array<Record<string, unknown>>,
    cleanQuery: string,
    targetPemakaianId?: string
): Record<string, unknown> | null {
    if (!items || items.length === 0) return null;

    const normalizedQuery = cleanQuery.trim().toUpperCase();
    const baseQuery = normalizedQuery.replace(/-REJECTED-.*$/i, '').trim();

    // 0. Jika targetPemakaianId diberikan, cari exact match pemakaian_id terlebih dahulu
    // (Penting: baik berstatus REJECTED maupun non-rejected, agar status riil WO di Lensa terdeteksi!)
    if (targetPemakaianId) {
        const normTarget = targetPemakaianId.trim().toUpperCase();
        const targetMatch = items.find(
            (item) =>
                String(item.pemakaian_id ?? '')
                    .trim()
                    .toUpperCase() === normTarget
        );
        if (targetMatch) return targetMatch;
    }

    // 1. Jika cleanQuery adalah numerik (pemakaian_id), cari exact match pemakaian_id di seluruh items
    if (/^\d+$/.test(cleanQuery.trim())) {
        const exactPemakaianMatch = items.find(
            (item) => String(item.pemakaian_id ?? '').trim() === cleanQuery.trim()
        );
        if (exactPemakaianMatch) return exactPemakaianMatch;
    }

    // 2. Pisahkan item non-rejected dan rejected
    const nonRejectedItems = items.filter(
        (item) => !isRejectedWONumber(item.wo_number?.toString())
    );

    // Prioritaskan non-rejected jika query umum (nomor WO / prefix)
    const candidateItems = nonRejectedItems.length > 0 ? nonRejectedItems : items;

    if (nonRejectedItems.length > 0 && nonRejectedItems.length < items.length) {
        actionLogger.info(
            `[selectBestCandidateWOLensaHeader] Ditemukan ${items.length} hasil untuk '${cleanQuery}' (${nonRejectedItems.length} valid, ${items.length - nonRejectedItems.length} rejected). Memilih item yang tidak rejected.`
        );
    }

    // 3. Exact match: pemakaian_id atau wo_number
    const exactMatch = candidateItems.find((item) => {
        const pId = String(item.pemakaian_id ?? '')
            .trim()
            .toUpperCase();
        const woNo = String(item.wo_number ?? '')
            .trim()
            .toUpperCase();
        return (
            pId === normalizedQuery ||
            woNo === normalizedQuery ||
            (baseQuery !== '' && (woNo === baseQuery || pId === baseQuery))
        );
    });
    if (exactMatch) return exactMatch;

    // 4. Partial / substring match
    const partialMatch = candidateItems.find((item) => {
        const woNo = String(item.wo_number ?? '')
            .trim()
            .toUpperCase();
        const pId = String(item.pemakaian_id ?? '')
            .trim()
            .toUpperCase();
        return (
            woNo.includes(normalizedQuery) ||
            pId.includes(normalizedQuery) ||
            (baseQuery !== '' && (woNo.includes(baseQuery) || pId.includes(baseQuery)))
        );
    });
    if (partialMatch) return partialMatch;

    // 5. Default: kandidat pertama
    return candidateItems[0] ?? null;
}

/**
 * Mengelompokkan prefix pencarian WO menjadi prefix primer (`yyMM` + statis) dan sub-prefix
 * anak (`DGPS2610`, `AOi42610`, dll.) yang hanya diperlukan bila base `yyMM` jenuh (>= MAX_PAGES_PREFIX)
 * atau gagal pada halaman 1. Menghindari ~40% duplikasi query substring di Lensa.
 */
export function partitionWOPrefixes(prefixes: readonly string[]): {
    primaryPrefixes: string[];
    childPrefixesByBase: Map<string, string[]>;
} {
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const raw of prefixes) {
        const trimmed = raw.trim();
        if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            ordered.push(trimmed);
        }
    }

    const baseMonths = new Set(ordered.filter((p) => /^\d{4}$/.test(p)));
    const primaryPrefixes: string[] = [];
    const childPrefixesByBase = new Map<string, string[]>();

    for (const prefix of ordered) {
        if (prefix.length > 4) {
            const suffix = prefix.slice(-4);
            if (baseMonths.has(suffix)) {
                const list = childPrefixesByBase.get(suffix) ?? [];
                list.push(prefix);
                childPrefixesByBase.set(suffix, list);
                continue;
            }
        }
        primaryPrefixes.push(prefix);
    }

    return { primaryPrefixes, childPrefixesByBase };
}
