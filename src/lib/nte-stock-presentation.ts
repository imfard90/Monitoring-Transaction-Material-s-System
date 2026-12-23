export type NteTabKey = 'tif' | 'telkom';
export type NteScopeBucket = 'warehouse' | 'technician' | 'installed' | 'all';
export type NteViewMode = 'summary' | 'serials';

export const NTE_CORE_ITEM_TYPES = [
    'ONT SINGLE',
    'ONT DUAL',
    'ONT PREMIUM',
    'ONT BIG',
    'ACCESS POINT (AP)',
    'STB',
    'ADD ON',
] as const;

export const NTE_TYPE_DISPLAY_ORDER = [
    ...NTE_CORE_ITEM_TYPES,
    'SFP',
    'L2SW',
    'MODEM',
    'REMOTE',
    'AKSESORIS AP',
] as const;

const NTE_SHORT_TYPE_LABELS: Record<string, string> = {
    'ONT SINGLE': 'ONT SINGLE',
    'ONT DUAL': 'ONT DUAL',
    'ONT PREMIUM': 'ONT PREMIUM',
    'ONT BIG': 'ONT BIG',
    'ACCESS POINT (AP)': 'AP',
    STB: 'STB',
    'ADD ON': 'ADD ON',
    SFP: 'SFP',
    L2SW: 'L2SW',
    MODEM: 'MODEM',
    REMOTE: 'REMOTE',
    'AKSESORIS AP': 'AKS. AP',
};

export function getNteCategoryShortLabel(category: string): string {
    return NTE_SHORT_TYPE_LABELS[category] ?? category;
}

export function sortNteItemTypes(types: Iterable<string>): string[] {
    const order = NTE_TYPE_DISPLAY_ORDER as readonly string[];
    return Array.from(new Set(types)).sort((a, b) => {
        const ia = order.indexOf(a);
        const ib = order.indexOf(b);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        return a.localeCompare(b);
    });
}

export function buildMatrixColumnTypes(observedTypes: Iterable<string>): string[] {
    return sortNteItemTypes([...NTE_CORE_ITEM_TYPES, ...observedTypes]);
}

export type NteStatusGroup =
    | 'available'
    | 'in_transit'
    | 'allocated'
    | 'technician'
    | 'unavailable'
    | 'installed';

export type NteBadgeVariant =
    | 'lightSuccess'
    | 'lightPrimary'
    | 'lightInfo'
    | 'lightWarning'
    | 'lightError'
    | 'outline'
    | 'gray';

/**
 * Normalize warehouse UI labels so Bambe never falls back to "Karangpilang" in Stock NTE views.
 */
export function sanitizeNteLabel(label: string | null | undefined): string {
    if (!label) return '—';
    return label.replace(/karangpilang/gi, 'Bambe').trim();
}

/**
 * Derive compact SO name from a warehouse UI label (e.g. "TIF SO Bambe" -> "Bambe").
 */
export function deriveNteSoName(label: string | null | undefined): string {
    const clean = sanitizeNteLabel(label);
    if (clean === '—') return clean;
    return clean
        .replace(/^TIF\s+SO\s+/i, '')
        .replace(/^SO\s+CCAN\s+/i, '')
        .replace(/^TIF\s+/i, '')
        .trim();
}

export interface NteStatusMeta {
    code: string;
    label: string;
    group: NteStatusGroup;
    variant: NteBadgeVariant;
    isAvailable: boolean;
}

const STATUS_META_MAP: Record<string, NteStatusMeta> = {
    AVAILABLE: {
        code: 'AVAILABLE',
        label: 'Available',
        group: 'available',
        variant: 'lightSuccess',
        isAvailable: true,
    },
    'AVAILABLE ASSET': {
        code: 'AVAILABLE ASSET',
        label: 'Available Asset',
        group: 'available',
        variant: 'lightPrimary',
        isAvailable: true,
    },
    ONDELIVERY: {
        code: 'ONDELIVERY',
        label: 'On Delivery',
        group: 'in_transit',
        variant: 'lightInfo',
        isAvailable: false,
    },
    'ONDELIVERY REFURBISHED': {
        code: 'ONDELIVERY REFURBISHED',
        label: 'On Delivery Refurbished',
        group: 'in_transit',
        variant: 'lightInfo',
        isAvailable: false,
    },
    ALLOCATED: {
        code: 'ALLOCATED',
        label: 'Allocated',
        group: 'allocated',
        variant: 'lightWarning',
        isAvailable: false,
    },
    ONPROCESS: {
        code: 'ONPROCESS',
        label: 'On Process',
        group: 'allocated',
        variant: 'lightWarning',
        isAvailable: false,
    },
    INTECHNICIAN: {
        code: 'INTECHNICIAN',
        label: 'Di Teknisi',
        group: 'technician',
        variant: 'lightWarning',
        isAvailable: false,
    },
    INSTALLED: {
        code: 'INSTALLED',
        label: 'Terpasang',
        group: 'installed',
        variant: 'gray',
        isAvailable: false,
    },
    'READY TO DISMANTLE': {
        code: 'READY TO DISMANTLE',
        label: 'Siap Dismantle',
        group: 'installed',
        variant: 'lightWarning',
        isAvailable: false,
    },
    UNAVAILABLE: {
        code: 'UNAVAILABLE',
        label: 'Unavailable',
        group: 'unavailable',
        variant: 'lightError',
        isAvailable: false,
    },
};

export function getNteStatusMeta(statusCode: string | null | undefined): NteStatusMeta {
    const normalized = (statusCode ?? '').trim().toUpperCase();
    return (
        STATUS_META_MAP[normalized] ?? {
            code: normalized || 'UNKNOWN',
            label: normalized || 'Tidak Diketahui',
            group: 'unavailable',
            variant: 'outline',
            isAvailable: false,
        }
    );
}

export function getNteConditionMeta(condition: string | null | undefined): {
    label: string;
    variant: NteBadgeVariant;
} {
    const normalized = (condition ?? '').trim().toUpperCase();
    if (normalized === 'NORMAL') {
        return { label: 'Normal', variant: 'lightSuccess' };
    }
    if (normalized === 'REFURBISH') {
        return { label: 'Refurbish', variant: 'lightInfo' };
    }
    if (normalized === 'DAMAGE') {
        return { label: 'Rusak', variant: 'lightError' };
    }
    return { label: normalized || '—', variant: 'gray' };
}

export function getNteOwnerMeta(owner: string | null | undefined): {
    label: string;
    variant: NteBadgeVariant;
} {
    const normalized = (owner ?? '').trim().toLowerCase();
    if (normalized === 'tif') {
        return { label: 'TIF', variant: 'lightPrimary' };
    }
    if (normalized === 'telkom') {
        return { label: 'TELKOM', variant: 'lightInfo' };
    }
    if (normalized === 'telkom akses') {
        return { label: 'TELKOM AKSES', variant: 'lightWarning' };
    }
    if (normalized === 'fiberhome') {
        return { label: 'FIBERHOME', variant: 'outline' };
    }
    if (normalized === 'tsel') {
        return { label: 'TSEL', variant: 'gray' };
    }
    return { label: (owner ?? '—').toUpperCase(), variant: 'gray' };
}

export const NTE_TRANSACTION_TYPE_LABELS: Record<string, string> = {
    'DISTRIBUTION TO TECHNICIAN': 'Distribusi ke Teknisi',
    INSTALLATION: 'Pemasangan Pelanggan',
    'DEVICE RETURN FROM TECHNICIAN': 'Retur dari Teknisi',
    IDO_RECEIVING: 'Penerimaan IDO Gudang',
    'STOCK TRANSFER': 'Transfer Antar Gudang',
    DISMANTLE: 'Dismantle Pelanggan',
    BULKUPLOAD: 'Unggah Massal Awal',
    'REPLACE NTE': 'Penggantian NTE',
    stock_transfer: 'Transfer Antar Gudang',
    send_to_technician: 'Distribusi ke Teknisi',
    installation: 'Pemasangan Pelanggan',
    return_from_technician: 'Retur dari Teknisi',
};

export function formatNteTransactionType(type: string | null | undefined): string {
    if (!type) return 'Mutasi NTE';
    return NTE_TRANSACTION_TYPE_LABELS[type] ?? type;
}
