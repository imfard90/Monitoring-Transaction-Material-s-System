# AGENTS.md — Pedoman Kerja MTMS

> **Wajib dibaca sebelum mengubah kode.** Pedoman ini mengikat semua agen (manusia/AI) yang bekerja di repo Monitoring Transaction Material's System (MTMS). Berdasarkan hasil audit `docs/AUDIT_REPORT.md`.

## 0. Prioritas Instruksi & Sumber Kebenaran

- Ikuti platform/system/developer safety constraints terlebih dahulu, lalu instruksi langsung terbaru dari pengguna. Mode Plan melarang edits; Act mengizinkan perubahan sesuai permintaan.
- Untuk repo-specific requirements, bagian keamanan, bisnis, dan data di `AGENTS.md` bersifat wajib. `bispro.md` menetapkan alur bisnis; `docs/AUDIT_REPORT.md` mencatat temuan dan prioritas audit. Jika ada konflik material, jangan menebak—jelaskan konflik dan minta klarifikasi.
- Terapkan `.agents/rules/` sebagai standar rekayasa umum dan `.cline/workflows/` sebagai prosedur operasional perintah. Skills/personas memberi metode khusus, bukan mengganti kebijakan wajib di atas.
- Kontrak teknis otoritatif: migrasi aktif dan repository terkait; otorisasi: `src/lib/auth-server.ts`; Google Sheets: `src/lib/google_ecosystem/README.md` dan `.agents/skills/google-sheets/SKILL.md`.
- **Konsistensi Desain & Histori Pembahasan:** Sebelum merancang atau mengeksekusi fitur baru / refactoring (terutama data pipeline, skema, dan migrasi), agen **wajib** memeriksa dan mematuhi catatan keputusan di `docs/adr/` (termasuk ADR-007) serta konteks histori pembahasan sebelumnya. Dilarang mengubah arah arsitektur yang sudah disepakati (misalnya kembali ke in-memory ETL atau bypass tabel normalisasi) tanpa persetujuan eksplisit.
- Handoff/status note hanya petunjuk sementara; verifikasi ulang isinya pada sumber di atas dan kondisi repo terkini. Tidak ada framework tambahan atau pencatatan memori otomatis yang diwajibkan.

## 1. Prinsip Mutlak

### 1.1 Otorisasi Server Action & Route Internal (P0)

- **Setiap** server action yang membaca/menulis data domain **wajib** memanggil `getSessionUser()`/`getSessionNik()` di awal.
- Aksi baca berdasarkan ID (`headerId`, `sap_out_id`, dll) **wajib** memvalidasi kepemilikan: untuk Staff, cek `warehouseIds`/PIC; untuk non-Staff, cek peran admin/supervisor.
- **Otorisasi Sebelum Mutasi:** Operasi ubah/hapus berdasarkan ID wajib mengambil target record dan memverifikasi `requireWarehouseAccess()` / hak akses **sebelum** mengeksekusi `UPDATE`/`DELETE`.
- **Isolasi Endpoint `'use server'`:** Dilarang mengekspor helper dekripsi kredensial (mis. `resolveWarehouseLensaCredentials`) atau trigger internal bypass-auth (mis. `internalTriggerScraping`) dari file `'use server'`; pisahkan ke helper non-action (`_lib/`, `services/`).
- **Dilarang fail-open**: jika sesi invalid, lempar `errors.auth()`/`AuthorizationError` atau kembalikan error fail-closed eksplisit. Jangan return `true`/data kosong seolah sukses.
- Aksi manajemen (`management/*`) **wajib** cek peran admin eksplisit (`canAccessManagement` / `requireManagementAccess`), bukan hanya `!isStaff`.
- **Endpoint Operasional Internal (`/api/internal/*`, `/api/health`)**: `/api/internal/*` wajib menolak request eksternal (header `cf-connecting-ip`/`x-forwarded-for`) kecuali disertai bearer `INTERNAL_HEALTH_TOKEN` valid (timing-safe) atau sesi admin eksplisit; `/api/health` wajib meredaksi field sensitif (`pid`, `contexts`, rincian `checks`) untuk pemanggil eksternal tanpa token.

### 1.2 Business Rules di Database (P0)

- Operasi inventory kritis (mutasi, rekon, return, edit qty) **wajib** via stored procedure/function di schema `inventory`.
- **Dilarang** menulis logika bisnis kuantitas/sequence/auto-close di app layer.
- `id_trx` **wajib** dari sequence database (`nextval`), bukan `COUNT(*)`.
- Validasi `qty_used <= qty_req` wajib di SP dengan `FOR UPDATE` + `RAISE EXCEPTION`.
- Setiap SP baru menyertakan: validasi input, lock baris, atomic update, audit movement, auto-close (jika relevan).

### 1.3 Akses Data via Repository (P1)

- Semua pemanggilan SP dari kode **wajib** melalui `src/lib/repositories/*.repository.ts`.
- **Dilarang** `sql\`CALL inventory.sp_*\`` langsung di server action.
- Repository **wajib** sinkron dengan signature SP aktif. Saat mengubah SP, perbarui repository + migrasi.

### 1.4 Migrasi Database (P0)

- Gunakan migration runner yang melacak versi (tabel `migrations`/`schema_migrations`).
- Penomoran migrasi **unik** dan berurutan; tidak boleh dua file nomor sama.
- Runner **wajib** `process.exit(1)` saat gagal.
- Setiap migrasi bersifat idempoten (`CREATE OR REPLACE`, `IF NOT EXISTS`) kecuali perlu migrasi data; dokumentasikan rollback.

### 1.5 Integrasi Google Sheets (P1)

- Akses Google Sheets dari kode aplikasi wajib memakai library resmi `googleapis` melalui modul server-only `src/lib/google_ecosystem/google-sheets-api.ts`; jangan membuat ulang autentikasi/request REST secara manual di fitur aplikasi.
- Credential service account hanya dibaca dari `GOOGLE_APPLICATION_CREDENTIALS` yang menunjuk ke file JSON lokal/secret manager. Jangan commit, mencetak, atau mengirim isi credential ke client/log.
- Scope minimum: read menggunakan `spreadsheets.readonly`; fungsi update menggunakan `spreadsheets` hanya saat diperlukan. Write tetap memerlukan autentikasi, otorisasi, validasi input/domain, dan akses Editor spreadsheet.
- Pertahankan batas range 250 baris dan eksplisit; jangan menjalankan write nyata tanpa persetujuan dan target nonproduksi/range uji yang disetujui.
- MCP Google Sheets lokal hanya untuk development, read-only, dan terpisah dari API aplikasi. Jangan menambahkan tool write atau menaikkan scope MCP.
- Ikuti skill `.agents/skills/google-sheets/SKILL.md` dan dokumentasi `src/lib/google_ecosystem/README.md`.

### 1.6 External REST API & API Key (P0)

- **Autentikasi & Otorisasi:** Setiap endpoint publik/eksternal (`src/app/api/v1/...`) **wajib** memanggil `authenticateApiRequest(req)` dari `@/lib/security/api-auth` di baris pertama handler.
- **Hashing API Key:** Format key adalah `mtms_live_<64-hex>`. Plaintext key hanya ditampilkan **satu kali** saat dibuat di User Profile. Kolom `auth.user.api_key` **hanya** menyimpan hash SHA-256 (`hashApiKey()` dari `@/lib/security/api-key`). **Dilarang keras** menyimpan atau mencatat plaintext key di log.
- **Admin Approval Gate (`appr_api`):** Meskipun key valid, request **wajib ditolak** dengan `403 Forbidden` jika `appr_api !== true`. Pengubahan approval hanya boleh dilakukan Admin via `requireManagementAccess()` di Manajemen Pengguna.
- **Atomic Per-User Rate Limiting:** Batas request (default: 1 request / 300 detik per user) dikelola atomik di Redis via `checkAndConsumeApiRateLimit()`. Konsumsi kuota dilakukan **sebelum** verifikasi approval, sehingga request berulang yang ditolak (403) tetap menghabiskan jatah 5 menit untuk mencegah abuse. Jika rate limit terlampaui, kembalikan `429 Too Many Requests` disertai header `Retry-After: <detik>` dan properti RFC 9457 `retryAt`.
- **Scoping Akses Data:** Data yang disajikan via API wajib menerapkan scoping peran MTMS: Staff hanya melihat data gudang di mana NIK-nya terdaftar sebagai `pic_1` atau `pic_2` di `inventory.mas_wh`; Non-Staff dapat melihat seluruh gudang.
- **Kontrak Response Standar:**
  - Sukses: Gunakan `apiSuccessResponse(data, meta)` dari `@/lib/api-response` (`{ data: [...], meta: { total, timestamp } }`) dengan header `Cache-Control: private, no-cache, no-store, max-age=0, must-revalidate`.
  - Error: Gunakan `problemResponse({ status, title, detail, ... })` dari `@/lib/api-response` berstandar RFC 9457 `application/problem+json`.

### 1.7 Pemanfaatan MCP Server (P1)

- **Prioritas MCP Aktif**: Agen wajib memprioritaskan server MCP yang tersedia sesuai domain tugasnya:
  - **Database Introspection (`postgres`)**: Wajib gunakan `postgres__query` / `mcp__postgres__query` untuk memeriksa skema, indeks, struktur tabel, dan rencana query (`EXPLAIN`). Dilarang membuat skrip ad-hoc node/cURL untuk membaca database.
  - **Operasi GitHub (`github`)**: Wajib gunakan tool MCP GitHub (`get_pull_request`, `get_pull_request_files`, `list_commits`, `search_code`, `create_pull_request_review`, dll.) untuk analisis PR, penelusuran riwayat commit, dan pencarian kode remote tanpa scraping manual.
  - **Dokumentasi Framework (`context7`)**: Wajib gunakan `resolve-library-id` dan `query-docs` untuk mencari dokumentasi resmi dan termutakhir pustaka (Next.js, React, Tailwind, Kysely, TanStack Table) daripada menebak dari data latih.
  - **Sinkronisasi Google Sheets (`mtms-google-sheets`)**: Wajib gunakan `list_sheets` dan `read_sheet_range` untuk introspeksi data spreadsheet eksternal secara read-only.
- **Prinsip Least Privilege**: Server MCP database dan Google Sheets bersifat strictly read-only. Tool mutasi pada GitHub MCP wajib meminta persetujuan pengguna sebelum dijalankan. Kredensial MCP (PAT, password DB) tidak boleh dicatat dalam chat/log atau di-commit ke Git.

### 1.8 Bundle Icon Lokal & Kebijakan CSP (P0)

- **Zero Runtime External Fetch**: MTMS menerapkan CSP ketat (`connect-src 'self' https://challenges.cloudflare.com`). Browser dilarang keras melakukan fetch ke domain eksternal seperti `api.iconify.design`.
- **Local Icon Bundling**: Semua icon (`solar:*`, `lucide:*`, `mdi:*`, `ri:*`) WAJIB dibundle secara lokal ke `src/lib/icons/bundled-icons.json`.
- **Otomatisasi Bundle**: Setiap penambahan/perubahan icon di `src/` WAJIB menjalankan `pnpm icons:bundle`. Build produksi (`pnpm build`) dan tes `tests/unit/bundled-icons.test.ts` memverifikasi bahwa 100% icon di `src/` telah terdaftar di bundle lokal.
- **Validasi Nama Icon**: Pastikan nama icon valid di registry resmi sebelum digunakan untuk mencegah error `not_found`.

### 1.9 Arsitektur Database-Centric ELT & Pipeline Scraper (P0)

- **Pola ELT Murni (Extract-Load-Transform):** Seluruh pipeline ingest scraper (K-PRO, Out Lensa Ref, WO Lensa Ref) **wajib** mengikuti arsitektur ELT Database-Centric (ADR-007). Scraper worker (Playwright/Node.js) hanya bertugas:
  1. *Extract*: Ambil payload mentah dari portal sumber tanpa parsing/kalkulasi bisnis berat di runtime Node.js.
  2. *Load*: Simpan raw payload apa adanya ke tabel staging (`staging.*_raw` / `etl.staging_*_raw`) dengan metadata batch (`batch_id UUID`, hirarki wilayah).
  3. *Transform*: Panggil Stored Procedure database (`inventory.sp_process_*` / `etl.sp_process_*`) untuk melakukan sanitasi, casting tipe data strict, deduplikasi, dan upsert relasional di engine PostgreSQL.
  4. *Finalize & Logging*: Catat ringkasan metriks pemrosesan ke monitoring terpusat `inventory.scraper_cronjob_log`.
- **Normalisasi Teks & Lookup Alias di Database:** Normalisasi variasi nama gudang dan material pihak ketiga **wajib** menggunakan tabel master lookup database:
  - `inventory.warehouse_alias`: pemetaan nama gudang upstream ke master `inventory.mas_wh(id)`.
  - `inventory.material_alias`: pemetaan nama/deskripsi material non-standar ke `inventory.materials(code)`.
  - `inventory.unmapped_alias_log`: penampung otomatis anomali alias baru yang belum terdaftar agar pipeline tidak patah.
  **Dilarang keras** menulis hardcoded dictionary/string mapping (misal `switch-case` atau objek statis) di kode TypeScript aplikasi.
- **Lock-Safe Materialized View Refresh:** Pemanggilan `REFRESH MATERIALIZED VIEW CONCURRENTLY` pasca-sinkronisasi worker yang berpotensi bentrok dengan scheduler (`pg_cron`) **wajib** dilindungi transaction advisory lock (`pg_try_advisory_xact_lock(...)`). Jika lock sedang dipegang sesi lain, refresh dilewati dengan aman (`refreshed = false`) tanpa melempar error konkurensi.
- **Retensi Log & Pembersihan Data Otomatis:** Log pemrosesan job dan data staging yang telah berstatus `'PROCESSED'` dibersihkan otomatis dengan retensi terdefinisi (misal: 90 hari = 60 hari garansi transaksi + 30 hari buffer) di dalam SP atau jadwal cron. Data `'FAILED'` tidak dihapus otomatis agar dapat diaudit.

### 1.10 Tata Kelola Toolchain Agen: UI UX Pro Max, Impeccable & Ponytail (P1)

Setiap agen di repositori ini wajib mematuhi pembagian tanggung jawab berikut agar tidak terjadi tumpang tindih antar-skill:

| Domain Tugas | Otoritas Utama | Implementasi & Alat |
|---|---|---|
| **Design System** | `ui-ux-pro-max` | `design-system/mtms/MASTER.md` (+ `pages/*.md`), `.agents/skills/ui-ux-pro-max/scripts/search.py` |
| **Warna & Typography** | `ui-ux-pro-max` | Token Tailwind v4 di `src/app/css/globals.css`, font `next/font/google` (`Plus_Jakarta_Sans`), kontras WCAG AA |
| **UI/UX Review** | `impeccable` | `.agent/skills/impeccable` (`critique`, `audit`), CLI `npx impeccable detect src/` |
| **UI Polishing** | `impeccable` | `polish`, `typeset`, `colorize`, `layout`, `clarify`, `harden` (menghormati token `ui-ux-pro-max`) |
| **Code Efficiency** | `ponytail` | `.agents/rules/ponytail.md` & skill `ponytail` — *smallest complete change*, reuse helper/primitif |
| **Mengurangi Dependency** | `ponytail` | Dilarang menambah dependency untuk hal yang bisa diselesaikan platform/CSS/stdlib atau paket terpasang |
| **Anti-Overengineering** | `ponytail` | Dilarang wrapper/abstraksi spekulatif ("for later"), opsi tak diminta, atau duplikasi komponen |

**Batas Mutlak Ponytail di MTMS:** Prinsip minimalisme Ponytail **dilarang keras** memotong atau melemahkan:
1. Otorisasi sesi (`getSessionUser` / `getSessionNik` + scoping gudang, §1.1),
2. Invarian & Stored Procedure database `inventory` (§1.2–§1.4),
3. Validasi Zod, idempotency mutasi, rate limiting `failClosed: true`, dan keamanan REST API (§1.6),
4. Bundling icon lokal + CSP strict (`pnpm icons:bundle`, §1.8),
5. Aksesibilitas WCAG AA (`focus-visible`, `aria-label`, `prefers-reduced-motion`).

### 1.10 Windows Sync Hub Primary Worker & Failback Otomatis (P1)

- Sinkronisasi berat/eksternal (K-PRO, Out Lensa, WO Lensa, Bulk Intech) dapat menggunakan Windows Sync Hub (`WIN_SYNC_BRIDGE_URL` + `WIN_SYNC_BRIDGE_TOKEN`) sebagai worker primer dengan failback otomatis ke worker server/Playwright (`src/lib/workers/win-sync-bridge-client.ts`).
- HTTP client bridge wajib memiliki grace buffer `+15` detik di atas `timeoutSecs` agar Windows Hub selesai mematikan child worker dan mengembalikan `WinSyncWorkerEnvelope` terstruktur sebelum koneksi diputus; kegagalan token `HTTP 401/403` wajib dicatat terpisah (`AUTH_REJECTED`).
- Konkurensi worker (`warehousePoolSize`) wajib mengikuti status live `checkWinSyncBridgeHealth().online`, bukan sekadar konfigurasi statis `.env`, agar failback server ketika Hub offline berjalan penuh tanpa throttling.
- Kegagalan parsial target atau kegagalan ETL di tengah batch (mis. `kpro-win-bridge.ts`) wajib membatalkan keberhasilan parsial dan memicu failback/status gagal yang akurat (`null` + job `'FAILED'`).

## 2. Alur Kerja Wajib

Sebelum menyatakan tugas selesai, pastikan:

1. **Baca `docs/AUDIT_REPORT.md`** — periksa apakah tugas berkaitan dengan temuan; selesaikan sesuai prioritas (P0 > P1 > P2 > P3).
2. **Otorisasi** — setiap server action baru/diubah memenuhi §1.1.
3. **Business rules** — perubahan logika inventory memenuhi §1.2; buat/ubah SP + migrasi jika perlu.
4. **Repository** — akses data via repository (§1.3).
5. **Validasi input** — gunakan Zod schema untuk setiap payload server action; `safeParse` di awal.
6. **Idempotency** — operasi tulis inventory menggunakan `checkAndStoreIdempotency` dengan `idemKey`.
7. **Error handling** — gunakan `AppError`/subkelas dari `src/lib/errors.ts`; action return `{ success, data?, error? }`; gunakan `toActionResult()` wrapper (P2-M4) untuk standar error handling otomatis; **tidak** `console.error` di server (gunakan `actionLogger`/`securityLogger`).
8. **Logging** — redact field spesifik (`password`, `token`, `authorization`), bukan seluruh `err`/`stack`.
9. **Tes** — harness vitest sudah disetup (P1-Q1). Unit test di `tests/unit/` (mock, no DB); integration test di `tests/integration/` (read-only, butuh `DATABASE_URL`, auto-skip jika unset). Untuk perubahan SP/business rule, tambahkan integration test verifikasi objek. Untuk perubahan server action authz, tambahkan unit test positif/negatif (mock `@/lib/auth-server` via `tests/helpers/mock-auth.ts`).
10. **Type-check & lint** — `npx tsc --noEmit` dan `npx biome lint .` harus lolos sebelum commit.
11. **Rate limiting** — gunakan `src/lib/security/rate-limit.ts` (unified, P2-S3); dua signature: `rateLimit(key, {limit, windowMs, failClosed?})` atau `rateLimit(identifier, limit, windowSec, { failClosed? })`. Wajib `failClosed: true` untuk endpoint autentikasi, forgot password, pencabutan sesi, dan mutasi kritikal.
12. **Action file structure** — file action besar (>400 baris) dipecah jadi `*-queries.ts` (read) + `*-commands.ts` (write, `'use server'`) + barrel re-export (P2-M2). Lihat `tag-actions.ts`/`out-lensa-actions.ts` sebagai pola.
13. **Dashboard queries & pagination** — semua query list/dashboard harus punya `.limit()` + `.orderBy()` eksplisit (P2-P1). Gunakan `parsePaginationParams` (`src/lib/utils/pagination.ts`) agar parameter URL non-numerik tidak memicu `NaN`. Untuk paginasi `UNION ALL` bervolume besar (`hasil-rekon`), dorong filter dan Top-N `ORDER BY ... LIMIT (offset + pageSize)` ke setiap cabang daripada `COUNT(*) OVER()` di CTE penuh. Jalankan query independen (`count`, `list`, `filterOptions`) secara paralel (`Promise.all`), dan manfaatkan `React.cache()` di `src/lib/auth-server.ts` untuk deduplikasi sesi per render SSR.
- **Tanggal Lensa Ref** — query untuk `inventory.wo_lensa_header` (WO Lensa Ref) dan `inventory.out_lensa_ref_header` (Out Lensa Ref) wajib menggunakan kolom `formatted_date` sebagai sumber tanggal; jangan mengganti dengan timestamp atau kolom tanggal lain tanpa verifikasi skema dan kebutuhan bisnis. Sebelum menambahkan/mengubah filter tanggal seperti “hari ini”, rentang tanggal, atau zona waktu, verifikasi dulu tipe kolom, nilai/data aktual, dan arti tanggal bisnis. Jangan mengasumsikan bahwa `formatted_date = CURRENT_DATE` sesuai untuk semua query; pertahankan filter yang diminta secara spesifik.
14. **Logging redaction** — redact field spesifik (`password`, `token`, `authorization`, `*.secret`, `cookies`), bukan seluruh `err`/`stack` (P3-Q2).
15. **Server logging** — tidak ada `console.*` di server code; gunakan `actionLogger`/`securityLogger`/`dbLogger`/`cacheLogger` dari `lib/logger.ts` (P3-Q3).
16. **Encryption keys** — gunakan `crypto.createHash('sha256').digest()` untuk derive 32-byte key dari env secret, bukan `slice(0,32)` (P3-S6).
17. **HR reference data** — gunakan `hrRepository` (`lib/repositories/hr.repository.ts`) untuk query `getTechnicians`/`getBranches`/`getTechnicianByNik`/`getMitras`; jangan duplikat query di server action (P3-M3).
18. **Presence tracking** — gunakan `SET NX EX` atomik, bukan `get`→`set` race (P3-P3).
19. **pg_cron scheduling** — jadwal cron dipisah ke `scripts/post-deploy/`; migrasi hanya membuat extension + procedure (P3-D6).
20. **Environment template** — `.env.example` wajib di-commit sebagai template; `.env` tidak boleh di-commit (P3-S5).
21. **reactStrictMode** — `true` di `next.config.mjs` (P3-Q4).
22. **External REST API endpoints** — route handler di `src/app/api/v1/*` wajib menerapkan autentikasi bearer key SHA-256, rate limiting 5 menit atomik per-user via Redis, validasi gate `appr_api`, RFC 9457 Problem Details error envelope, dan metadata success envelope (§1.6).
23. **MCP Tooling Priority** — Utamakan penggunaan MCP aktif (`postgres`, `github`, `context7`, `mtms-google-sheets`) untuk tugas domain terkait sebelum menulis skrip baru atau berspekulasi (§1.7).
24. **Local icon bundling & browser cache** — setiap penambahan icon di UI wajib menyertakan bundle lokal via `pnpm icons:bundle` dan lolos tes `tests/unit/bundled-icons.test.ts` (§1.8). Komponen/aset statis (bundle icon lokal, preferensi UI sidebar/tema) dipertahankan di `localStorage` sampai user menghapus cache browser; notifikasi sesi login transien (seperti Toast Kehadiran) menggunakan `sessionStorage` (§3.4).
25. **Konsistensi Desain & Review ADR** — periksa `docs/adr/` (terutama ADR-007) dan histori keputusan teknis sebelum merancang atau memodifikasi pipeline data, skema basis data, dan modul integrasi (§0).
26. **Database-Centric ELT & Normalisasi Alias** — pipeline scraper (K-PRO, Out Lensa, WO Lensa) wajib menerapkan arsitektur ELT Database-Centric, normalisasi teks via master alias di database (`inventory.warehouse_alias`, `inventory.material_alias`, `inventory.unmapped_alias_log`), dan advisory lock aman pada refresh materialized view (§1.9).


## 3. Aturan Kode Spesifik

### 3.1 Struktur

- Server actions: `src/app/<feature>/_actions/*.ts` dengan `'use server'` di atas.
- Read queries: pertimbangkan `src/lib/queries/*.ts` untuk dipakai ulang.
- Komponen: `src/app/<feature>/_components/*.tsx` + `src/components/ui/*` (primitif).
- Repository: `src/lib/repositories/*.repository.ts` (factory `createXRepository(db)`).
- Helpers HR umum: konsolidasi ke `src/lib/repositories/hr.repository.ts` (jangan duplikasi `getBranches`/`getTechnicians`).
- External API routes: `src/app/api/v1/<feature>/route.ts`.
- External API services: `src/lib/services/*-api.service.ts`.
- External API security & utils: `src/lib/security/api-auth.ts`, `src/lib/security/api-key.ts`, `src/lib/security/api-rate-limit.ts`, `src/lib/api-response.ts`.


### 3.2 Keamanan

- Jangan hardcode secret; gunakan env + `.env.example` untuk referensi.
- `MFA_ENCRYPTION_SECRET` minimal 32 byte; gunakan AES-256-GCM; jangan `slice(0,32)`.
- Reset password wajib verifikasi token via Better Auth (jangan TODO/dummy); pencabutan sesi (`revokeAllUserSessions`) wajib memverifikasi password akun (`verifyPassword` dari `better-auth/crypto`) dan tidak boleh hanya bermodal email.
- Rate limiter: terpusat pada satu modul (`src/lib/security/rate-limit.ts`) dengan mode `{ failClosed: true }` wajib untuk alur autentikasi/keamanan; modul lama `src/lib/rate-limit.ts` telah dihapus.
- Middleware `proxy.ts` hanya untuk UX redirect, bukan otorisasi data.

### 3.3 Database

- Schema: `inventory` (transaksi/stok), `hr` (karyawan/teknisi), `auth` (Better Auth), `nte_inventory` (NTE/SCMT), `analytics` (MViews), `etl` (staging ELT).
- Indeks wajib pada kolom filter dan seluruh kolom Foreign Key (`warehouse_id`, `header_id`, `designator_id`, `end_status`, `nik_teknisi`, `created_at`, `request_time`).
- Pagination default (`LIMIT`/`OFFSET`) pada query list dashboard via `parsePaginationParams`.
- `SECURITY INVOKER` default; setiap prosedur/fungsi `SECURITY DEFINER` **wajib** menyertakan justifikasi tertulis dan mengunci `SET search_path = <schema_terkait>, pg_temp`.

### 3.4 Komponen/UI & Desain Sistem

- **Primitif UI Wajib Dipakai Ulang**: Gunakan primitif yang ada di `src/components/ui/*` (berbasis Radix + CVA). Dilarang membuat primitif baru sebelum mengecek komponen yang sudah ada. Search field generik terkontrol tinggal di `src/components/ui/search-field.tsx`; `CardBox` tidak dipertahankan—gunakan `Card` dari `src/components/ui/card.tsx` dan komposisikan `className` per pemakaian.
- **Batas shared app dan UI primitives**: `DataTable` serta `DataTablePagination` bergantung pada TanStack Table dan tetap berada di `src/app/components/shared/` (atau lokasi khusus tabel aplikasi); kontrol gudang/regional, `ErrorBoundary`, `ToastHelper`, dan pola/form berbasis copy MTMS juga tetap di lapisan aplikasi/domain. Jangan memindahkan komponen berdasarkan frekuensi pemakaian saja; UI primitive harus bersifat generik, mandiri dari domain, dan tidak membawa kebijakan aplikasi.
- **Search field terkontrol**: Gunakan `src/components/ui/search-field.tsx` untuk input pencarian terkontrol lintas halaman. Pertahankan callback/filter, label aksesibel tombol clear, dan sembunyikan affordance clear native browser bila tombol clear kustom dipakai (termasuk `type="search"`). Placeholder menyebutkan bidang yang dapat dicari; filter teknisi mencocokkan NIK atau nama.
- **Token Tema & Konsistensi Visual**: Gunakan token tema Tailwind v4 (`--color-primary`, `--radius-*`, `--shadow-*`, `--color-muted`) melalui kelas Tailwind semantik, jangan hardcode nilai literal atau palet warna mentah.
- **Prioritas UX MTMS**:
  1. *Form & Transaksi Domain*: Validasi Zod sinkron client-server, feedback loading/pending eksplisit pada tombol submit, dialog konfirmasi untuk aksi destruktif.
  2. *Dashboard Operasional*: Data table (TanStack Table) dengan pagination server-side (`LIMIT`/`OFFSET`), status badge semantik, empty/error state informatif.
  3. *Konsistensi & Aksesibilitas Lintas Halaman*: Kontras WCAG AA, navigasi keyboard (`focus-visible`), hormati `prefers-reduced-motion`, dark mode konsisten, salinan teks Bahasa Indonesia yang sopan dan spesifik.
- **State & Caching**: State server via React Query/TanStack Table; jangan simpan token/password di `localStorage`.
  - *Komponen Statis & Preferensi UI (`localStorage`)*: Simpan state komponen statis (bundle koleksi icon lokal `registerBundledIcons`, preferensi widget/sidebar minimized, preferensi tema) di `localStorage` agar bertahan sampai pengguna menghapus cache browser.
  - *Notifikasi Transien Sesi (`sessionStorage`)*: Notifikasi sambutan atau kehadiran harian (seperti `AttendanceToast`) menggunakan `sessionStorage` agar menyapa sekali per sesi login/tab browser.
  - *Aset Statis & Service Worker*: Service worker (`src/sw.ts`) hanya cache aset statis. Aset statis `/images/*` dan `/favicon.svg` disetel dengan header cache browser jangka panjang (`immutable`).
- **Icon Bundling Lokal**: Semua icon (`solar:*`, `lucide:*`, `mdi:*`, `ri:*`) wajib dibundle ke `src/lib/icons/bundled-icons.json` menggunakan `pnpm icons:bundle`. Dilarang runtime fetch ke Iconify API karena diblokir CSP (§1.8).
- **Panduan UI/UX & Pembagian Peran**:
  - **Design system, warna, & tipografi**: Gunakan `ui-ux-pro-max` dan `design-system/mtms/MASTER.md` sebagai sumber kebenaran token dan komposisi.
  - **UI/UX review & polishing**: Gunakan `impeccable` (`critique`, `audit`, `polish`, serta `npx impeccable detect src/`) untuk mengecek anti-pattern visual, hierarki, copy, dan responsivitas.
  - **Efisiensi UI & ikon**: Untuk komponen baru, utamakan `lucide-react` dan transisi CSS/Tailwind (`tw-animate-css`) agar bundle icon/runtime tetap ramping; hindari `framer-motion` baru kecuali ada orkestrasi kompleks yang terukur.
  - Pada konflik aturan, otorisasi/business rules di `AGENTS.md` tetap memiliki prioritas tertinggi.

### 3.5 Efisiensi Kode, Dependency & Anti-Overengineering (Ponytail)

Terapkan standar `.agents/rules/ponytail.md` dan skill `ponytail` pada setiap perubahan kode:

1. **Before you write**: Baca pemanggil (*callers*), tes, fixture, dan config terkait terlebih dahulu. Jangan menulis kode di luar ruang lingkup permintaan.
2. **Reuse before adding**: Cek helper di `src/lib/`, repository di `src/lib/repositories/`, dan primitif di `src/components/ui/*` sebelum membuat utilitas/komponen baru.
3. **Zero unnecessary dependencies**: Gunakan fitur standar Node.js/Web API, CSS modern, atau dependency yang sudah terpasang. Jangan menambah paket baru untuk fungsi beberapa baris.
4. **No speculative wrappers**: Jangan membuat wrapper satu-implementasi, konfigurasi/opsi yang tidak diminta, atau kode *"for later"*. Penghapusan dead code dan dependency tak terpakai lebih diutamakan daripada penambahan kode baru.
5. **Shortcut Ledger (`shortcut:`)**: Jika terpaksa mengambil jalan pintas dengan batas kapasitas tertentu, wajib beri komentar satu baris `shortcut: <batas/limit>, <kapan harus di-upgrade>` (dapat diaudit via skill `ponytail-debt`).
6. **Ringkasan Akhir Agen**: Akhiri laporan pengerjaan teknis dengan 1–2 baris mengenai apa yang dilewati/belum dicek dan risiko yang perlu diketahui pengguna (kecuali untuk jawaban tanya-jawab sederhana).

## 4. Definisi Selesai (Definition of Done)

- [ ] Otorisasi sesuai §1.1.
- [ ] Business rules di SP (jika inventory) sesuai §1.2.
- [ ] Repository dipakai sesuai §1.3.
- [ ] Migrasi terlacak + idempoten.
- [ ] Zod validation untuk payload.
- [ ] Idempotency untuk tulis.
- [ ] Error handling terstruktur + logger.
- [ ] Tes minimal untuk SP/authz baru.
- [ ] `tsc` + `biome` lolos.
- [ ] Untuk perubahan UI: checklist UI terpenuhi (primitif `src/components/ui/*`, token tema `design-system/mtms/MASTER.md`, responsif, dark mode, a11y, state UI lengkap default/loading/empty/error, salinan Bahasa Indonesia, `ui-ux-pro-max` + `impeccable` review/polish + `npx impeccable detect`).
- [ ] Kepatuhan Ponytail: diff terkecil yang tuntas, tidak ada dependency/abstraksi baru yang tak perlu, seluruh caller/tes terdampak ikut diperbarui.
- [ ] Icon bundle lokal terverifikasi via `pnpm icons:bundle` & `tests/unit/bundled-icons.test.ts` (jika menambah/mengubah icon UI).
- [ ] External REST API sesuai standar §1.6 (jika membuat/mengubah endpoint publik).
- [ ] Pipeline scraper & normalisasi alias sesuai standar Database-Centric ELT (§1.9).
- [ ] Refresh Materialized View terproteksi transaction advisory lock dari tabrakan konkurensi `pg_cron`.
- [ ] Dokumentasi Keputusan (ADR): jika tugas memperkenalkan perubahan arsitektural lintas modul, skema kritis, atau pustaka baru, catat di `docs/adr/` menggunakan format `docs/adr/TEMPLATE.md` dan daftarkan di `docs/adr/README.md`.
- [ ] Verifikasi kepatuhan terhadap catatan arsitektur dan histori keputusan sebelumnya terlaksana.

- [ ] `docs/AUDIT_REPORT.md` diperbarui status temuan terkait.

## 5. Saat Ragu

Jika tugas menyentuh area berisiko tinggi (otorisasi, mutasi stok, migrasi, kredensial) dan tidak yakin:
1. **Jangan menebak**. Baca `docs/AUDIT_REPORT.md` dan kontrak SP.
2. Tanyakan pemilik produk/database.
3. Dokumentasikan asumsi di commit/PR.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
