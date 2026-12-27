# Post-Deploy: Konfigurasi Password Role `mtms_app` & `nexis_app`

> **Catatan Keamanan:** Password untuk role PostgreSQL `mtms_app` dan `nexis_app` **tidak pernah** disimpan di Git atau file migrasi (`AGENTS.md §3.2`). Gunakan panduan ini setelah `091_enable_full_rls_and_create_app_roles.sql` dijalankan.

## 1. Setel Password Role di PostgreSQL (Sebagai `imam` / `postgres`)

Generate 2 password acak yang kuat, lalu jalankan via `psql`:

```bash
export MTMS_APP_PASS="$(openssl rand -base64 32 | tr -d '/+=')"
export NEXIS_APP_PASS="$(openssl rand -base64 32 | tr -d '/+=')"

psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -v mtms_pass="$MTMS_APP_PASS" \
  -v nexis_pass="$NEXIS_APP_PASS" <<'SQL'
ALTER ROLE mtms_app WITH PASSWORD :'mtms_pass';
ALTER ROLE nexis_app WITH PASSWORD :'nexis_pass';
SQL
```

Verifikasi atribut role (pastikan `imam` tetap superuser, sedangkan `mtms_app` & `nexis_app` non-superuser):

```sql
SELECT rolname, rolsuper, rolbypassrls, rolcanlogin
FROM pg_roles
WHERE rolname IN ('imam', 'postgres', 'mtms_app', 'nexis_app')
ORDER BY rolname;
```

## 2. Kesiapan Runtime per Aplikasi

### A. NEXIS (`nexis_app`) — Siap Digunakan Setelah Password Disetel
- `nexis_app` memiliki hak tulis penuh pada schema `commerce`, `finance`, dan tabel ETL miliknya (`etl.import_jobs`, `etl.upload_logs`, `etl.staging_data_pid_*`, `etl.staging_data_sap_finance_tree_raw`), serta `SELECT` read-only pada tabel referensi MTMS (`inventory.wo_lensa_header`, `inventory.wo_lensa_list`, `inventory.rekon_used_header`, `inventory.materials`, `inventory.mas_wh`, `hr.branches`, `hr.technicians`, `hr.employees`) dan `INSERT` log ke `inventory.scraper_cronjob_log`.
- Policy RLS untuk `nexis_app` tidak bergantung pada `app.warehouse_ids`, sehingga koneksi `.env` NEXIS aman diarahkan ke `nexis_app`.

### B. MTMS (`mtms_app`) — Siap Cutover Setelah Deploy Kode Rilis `092` & `rls-context`
- Pondasi L2 pada kode MTMS telah diterapkan melalui:
  1. Migrasi `092_rls_guc_compatibility_and_shared_auth_prep.sql`: fungsi helper GUC (`inventory.rls_strict_enabled()`, `inventory.rls_can_access_warehouse(BIGINT)`, dll.), policy kompatibel Better Auth pada `auth.*` (`TO mtms_app`), serta tabel & view Shared Auth (`auth.applications`, `auth.user_app_access`, `auth.v_shared_user_identity`).
  2. `src/lib/db/rls-context.ts` + `installRlsPoolProxy(pool)` di `src/lib/db/db.ts`: injeksi GUC terisolasi via `AsyncLocalStorage` per request/worker (`app.rls_strict`, `app.worker_mode`, `app.scope_all`, `app.is_admin`, `app.warehouse_ids`, `app.current_user_id`), aman terhadap pool reuse ke caller unscoped (Better Auth).
  3. Wrapper `runWithDbRlsContext` / `runWithWorkerRlsContext` pada `/api/v1/stock`, `scraper-worker.ts`, dan `kpro-worker.ts`, serta helper `withUserDbRls` / `withWorkerDbRls` di `src/lib/auth-server.ts`.
- **Urutan cutover produksi (dijalankan oleh `root` setelah deploy kode & migrasi `092`):**
  1. Pastikan server produksi sudah pull build terbaru (memuat migrasi `092` dan `rls-context.ts`) dan `pnpm migrate` sudah dieksekusi oleh `imam`.
  2. Ambil connection URI terisolasi dari `/home/imfard/.config/mtms-nexis-db-roles.env` (`chmod 600`):
     - Arahkan `DATABASE_URL` di `.env` NEXIS ke `NEXIS_APP_DATABASE_URL`.
     - Arahkan `DATABASE_URL` runtime app/worker MTMS ke `MTMS_APP_DATABASE_URL` (simpan `MIGRATION_DATABASE_URL` / koneksi `imam` terpisah untuk `pnpm migrate`).
  3. Reload proses `pm2 reload all` dan verifikasi login Better Auth, endpoint `/api/v1/stock`, serta worker log.
- Selama masa transisi atau untuk eksekusi migrasi skema (`pnpm migrate`), `imam` tetap menjadi pemilik migrasi dan tidak diturunkan hak superuser-nya.
