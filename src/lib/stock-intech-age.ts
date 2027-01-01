import { toWibDateString } from '@/lib/date-wib';

function parseYmdUtcMs(ymd: string): number {
    const [year, month, day] = ymd.split('-').map(Number);
    return Date.UTC(year, month - 1, day);
}

export function formatStockAge(requestTime: string | Date, today = new Date()): string {
    const startYmd = toWibDateString(requestTime);
    const todayYmd = toWibDateString(today);
    if (!startYmd || !todayYmd) return '-';

    const [startY, startM, startD] = startYmd.split('-').map(Number);
    const [todayY, todayM] = todayYmd.split('-').map(Number);
    const startUtcMs = parseYmdUtcMs(startYmd);
    const todayUtcMs = parseYmdUtcMs(todayYmd);
    if (startUtcMs > todayUtcMs) return '-';

    const monthDifference = (todayY - startY) * 12 + (todayM - startM);
    const getMonthAnchorMs = (monthOffset: number) => {
        const targetStart = new Date(Date.UTC(startY, startM - 1 + monthOffset, 1));
        const lastDayOfTargetMonth = new Date(
            Date.UTC(targetStart.getUTCFullYear(), targetStart.getUTCMonth() + 1, 0)
        ).getUTCDate();
        return Date.UTC(
            targetStart.getUTCFullYear(),
            targetStart.getUTCMonth(),
            Math.min(startD, lastDayOfTargetMonth)
        );
    };

    let months = monthDifference;
    let monthAnchorMs = getMonthAnchorMs(months);
    if (monthAnchorMs > todayUtcMs) {
        months -= 1;
        monthAnchorMs = getMonthAnchorMs(months);
    }
    const days = Math.floor((todayUtcMs - monthAnchorMs) / 86_400_000);

    return `${months} bulan ${days} hari`;
}
