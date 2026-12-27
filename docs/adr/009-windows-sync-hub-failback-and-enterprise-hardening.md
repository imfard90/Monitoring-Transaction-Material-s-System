# ADR-009: Enterprise Hardening, Query Pushdown & Windows Sync Hub Failback Resilience

- **Status**: Accepted
- **Tanggal**: 2026-12-27
- **Pengusul**: Engineering Team & AI Agent
- **Komponen Terdampak**: Auth/Security (`src/lib/security/`, `src/app/auth/`, `src/app/api/internal/`), Server Actions (`out-sap`, `out-material`, `out-lensa-ref`, `wo-lensa-ref`, `stock-comparison`, `stock-movement`), Repository (`hasil-rekon.ts`), Scraper Bridges (`win-sync-bridge-client.ts`, `kpro-win-bridge.ts`, `lensa-*/sync-service.ts`, `scripts/sync-scmt-nte.py`), PostgreSQL Migration `094`

## 1. Konteks (Context)

Audit menyeluruh pasca implementasi RLS penuh & optimasi K-Pro Ref menemukan empat kelompok risiko reliabilitas dan keamanan:
1. **Inkonsistensi Batas Otorisasi & Rate Limit:** Sebagian Server Action tidak melakukan verifikasi sesi/kepemilikan sebelum mutasi atau mengekspor helper dekripsi kredensial, pencabutan sesi (`revokeAllUserSessions`) belum memverifikasi password akun, rate limiter masih berpusat di modul lama yang selalu fail-open, dan route internal (`/api/internal/lensa-browser`, `/api/health`) membocorkan metadata worker ke proxy eksternal.
2. **Query Bottleneck `hasil-rekon` & SSR Auth Overhead:** `getHasilRekonPaginated` membungkus `UNION ALL` + `TRIM()` join dalam satu CTE luar bersama `COUNT(*) OVER()`, memindai ~30,5 ribu baris per halaman (~46,7 ms), sementara beberapa halaman parsing `parseInt` tanpa guard `Number.isFinite`, dan `getSessionUser()` dipanggil ulang berkali-kali dalam satu render SSR.
3. **Timeout SCMT & Keandalan Failback Windows Sync Hub:** Pipeline Python `sync-scmt-nte.py` membuka koneksi TLS baru pada setiap dari 8.410+ panggilan API `full_enrich` sehingga melampaui batas timeout 600 detik; client HTTP Windows Bridge memiliki timeout yang sama persis dengan `timeoutSecs` pekerja Windows; error ETL parsial K-PRO tidak memicu failback; dan pool worker Lensa memakai cek env statis alih-alih status live `/health`.
4. **Higiene Prosedur & Indeks Database:** 6 stored procedure `SECURITY DEFINER` belum mengunci `search_path`, terdapat 12 kolom Foreign Key tanpa indeks, serta belum ada indeks fungsional `TRIM()` untuk `rekon_used_list` / `sap_out_header`.

## 2. Keputusan (Decision)

1. **Standardisasi Keamanan Aplikasi (Tahap A):**
   - Pindahkan seluruh rate limit ke `@/lib/security/rate-limit` dengan flag wajib `{ failClosed: true }` pada endpoint autentikasi, reset password, pencabutan sesi, dan mutasi kritikal.
   - Wajibkan verifikasi password (`verifyPassword` dari `better-auth/crypto`) dan rate limit per-IP/email pada `revokeAllUserSessions`.
   - Isolasi helper dekripsi kredensial ke modul server-only non-action (`_lib/lensa-credentials.ts`) dan un-export trigger internal yang tidak diautentikasi dari modul `'use server'`.
   - Terapkan otorisasi gudang **sebelum** mutasi pada `updateOutSapStatusToIntech`, wajibkan auth/ownership di semua read/mutation action, serta batasi akses `/api/internal/*` & redaksi eksternal `/api/health`.
2. **Optimasi Performa & Pushdown Query (Tahap B):**
   - Gunakan `React.cache()` untuk deduplikasi `getSessionUser()` per SSR render dan `parsePaginationParams` (`Number.isFinite`) di seluruh halaman/query paginasi.
   - Ganti CTE penuh `hasil-rekon` dengan per-branch predicate & Top-N `ORDER BY ... LIMIT (offset + pageSize)` di setiap cabang `UNION ALL` disertai query `COUNT(*)` paralel.
   - Tambah persistent HTTP/HTTPS Keep-Alive pool pada `scripts/sync-scmt-nte.py`, naikkan timeout `full_enrich` ke 1.200 detik (lock TTL 1.500 detik), tambah `+15s` client grace timeout pada `win-sync-bridge-client.ts`, failback otomatis pada error ETL parsial K-PRO, dan gunakan live `checkWinSyncBridgeHealth().online` untuk ukuran pool Lensa.
3. **Database Hardening (`Migration 094`):**
   - Kunci `SET search_path` pada semua 6 prosedur `SECURITY DEFINER`, hapus overload legacy 6-arg `sp_return_material`, dan tambahkan indeks FK serta indeks fungsional `TRIM()` / komposit / `pg_trgm`.

## 3. Konsekuensi (Consequences)

### Positif
- Query `hasil-rekon` turun dari ~46,69 ms (full scan 30,5k baris) ke ~0,46 ms; `wo_lensa_header` turun ke ~0,04 ms.
- Zero `SECURITY DEFINER` tanpa `search_path` dan zero FK utama tanpa indeks di skema aplikasi.
- Failback antar Windows Sync Hub dan server Playwright lebih deterministik tanpa *false success* atau *timeout race*.

### Kompromi / Trade-off
- `hasil-rekon` menjalankan dua sub-query `COUNT(*)` paralel terpisah dibanding `COUNT(*) OVER()` tunggal karena `UNION ALL` tabel besar tidak dapat mendorong Top-N indeks secara efektif bila dibungkus window function global.
- Client Windows Sync Hub membutuhkan margin timeout `+15s` dari durasi `timeoutSecs` pekerja agar envelope error dapat diterima bersih.

## 4. Alternatif yang Dipertimbangkan (Alternatives Considered)
- **Materialized View penuh untuk `hasil-rekon`:** Ditolak sebagai solusi utama halaman list karena data transaksi rekonsiliasi harus real-time per submit tanpa jeda refresh MView.
- **Memblokir `/api/internal/*` hanya di reverse proxy (Caddy):** Tidak cukup sebagai proteksi tunggal karena konfigurasi server berada di luar repositori; perlindungan tetap ditegakkan di layer Next.js route handler (*defense-in-depth*).
