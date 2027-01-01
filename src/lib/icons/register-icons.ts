import { addCollection, type IconifyJSON } from '@iconify/react';
import bundledCollections from './bundled-icons.json';

// Fingerprint versi bundle icon lokal berdasarkan prefix dan jumlah icon
const ICON_VERSION_FINGERPRINT = bundledCollections
    .map((c) => `${c.prefix}:${Object.keys(c.icons || {}).length}`)
    .join('-');
const STORAGE_KEY = `mtms_static_icons_${ICON_VERSION_FINGERPRINT}`;

let isRegistered = false;

/**
 * Registers locally bundled icons into Iconify storage.
 * Synchronizes with browser localStorage so static icon data is retained locally
 * until the user explicitly clears browser cache.
 * Eliminates runtime HTTP fetches to api.iconify.design and satisfies CSP.
 */
export function registerBundledIcons(): void {
    if (isRegistered) {
        return;
    }

    // Daftarkan langsung dari modul yang sudah ter-parse di memori (hindari JSON.parse ulang dari localStorage)
    for (const collection of bundledCollections) {
        addCollection(collection as unknown as IconifyJSON);
    }
    isRegistered = true;

    // Sinkronisasi localStorage dijalankan saat idle agar tidak memblokir thread awal / hydration
    if (typeof window !== 'undefined') {
        const persistCache = () => {
            try {
                for (let i = localStorage.length - 1; i >= 0; i--) {
                    const key = localStorage.key(i);
                    if (key?.startsWith('mtms_static_icons_') && key !== STORAGE_KEY) {
                        localStorage.removeItem(key);
                    }
                }
                if (!localStorage.getItem(STORAGE_KEY)) {
                    localStorage.setItem(STORAGE_KEY, JSON.stringify(bundledCollections));
                }
            } catch {
                // Abaikan jika quota penyimpanan terbatas
            }
        };

        if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(persistCache);
        } else {
            setTimeout(persistCache, 0);
        }
    }
}

// Auto-register upon import
registerBundledIcons();
