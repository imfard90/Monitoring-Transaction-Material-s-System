# ADR-008: Full Row Level Security (101 Tabel) & Pemisahan Role Runtime (`mtms_app` & `nexis_app`)

- **Status**: Accepted
- **Tanggal**: 2026-12-27
- **Pengusul**: Pemilik Sistem & AI Agent
- **Komponen Terdampak**: PostgreSQL Schemas (`auth`, `commerce`, `etl`, `finance`, `hr`, `inventory`, `nte_inventory`, `procurement`, `project`, `public`, `analytics`), MTMS, dan NEXIS

## 1. Konteks (Context)
Audit menyeluruh pada database bersama `gresik` menunjukkan:
1. Dari 101 tabel aplikasi di 10 schema, **49 tabel belum mengaktifkan RLS** (termasuk 4 tabel RBAC `auth.roles`, `auth.permissions`, `auth.role_permissions`, `auth.user_scopes` dari Migrasi 079, 9 tabel `nte_inventory`, 8 tabel `etl`, 2 tabel `public`, serta 26 tabel `commerce`, `finance`, `procurement`, dan `project`). Kondisi ini membuat integration test `L4 fix: RLS enabled on all tables (017)` gagal.
2. Kedua aplikasi (**MTMS** dan **NEXIS**) saat ini sama-sama terhubung sebagai superuser `imam` (`rolsuper = true, rolbypassrls = true`), yang secara otomatis melewati seluruh proteksi RLS maupun `REVOKE/GRANT` SQL.
3. Rencana ke depan menghendaki satu tabel `auth.user` dipakai untuk autentikasi terpadu MTMS dan NEXIS dengan kontrol akses di tingkat aplikasi, namun role `imam` tetap dipertahankan sebagai superuser/DBA/migrator.

## 2. Keputusan (Decision)
Melalui **Migrasi `091_enable_full_rls_and_create_app_roles.sql`**:
1. Mengaktifkan `ENABLE ROW LEVEL SECURITY` pada **seluruh 49 tabel yang masih OFF** hingga cakupan RLS mencapai **101/101 tabel aplikasi (100%)**, serta menyamakan `FORCE ROW LEVEL SECURITY` di seluruh 12 tabel `auth.*`.
2. Mempertahankan `imam` tetap sebagai superuser (`rolsuper = true`) untuk eksekusi migrasi (`pnpm migrate`) dan administrasi database.
3. Membuat 2 role PostgreSQL runtime non-superuser (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`) pada database `gresik`:
   - **`mtms_app`**: hak operasional aplikasi & worker MTMS lintas `inventory`, `hr`, `auth`, `nte_inventory`, `etl`, `public`, `project`, `procurement`, serta akses baca `analytics` & tabel inti `commerce`/`finance` NEXIS.
   - **`nexis_app`**: hak operasional penuh hanya pada `commerce.*`, `finance.*`, dan `etl.*` milik NEXIS, ditambah akses `SELECT` read-only pada tabel referensi MTMS (`inventory.wo_lensa_header`, `wo_lensa_list`, `rekon_used_header`, `materials`, `mas_wh`, `hr.branches`, `hr.technicians`, `hr.employees`) serta `SELECT, INSERT` khusus `inventory.scraper_cronjob_log`.
4. Password kedua role tidak dicatat di Git; penyetelan password didokumentasikan di `scripts/post-deploy/006_configure_app_roles.md`.
5. Mengalihkan `DATABASE_URL` MTMS ke `mtms_app` dilakukan terpisah di tahap lanjutan setelah `db.ts` menyuntikkan session GUC (`app.*`) dan policy `017` untuk Better Auth/worker disesuaikan.

## 3. Konsekuensi (Consequences)

### Positif
- Cakupan RLS mencapai **100%** (101/101 tabel aplikasi) sehingga batas isolasi tabel dan integration test L4 kembali hijau.
- `nexis_app` terisolasi keras pada level engine PostgreSQL: tidak dapat membaca kredensial `auth.account`/`auth."twoFactor"` dan tidak dapat memodifikasi stok maupun transaksi `inventory.*` atau `nte_inventory.*`.
- Tidak ada downtime pada MTMS maupun NEXIS karena `imam` tidak diturunkan dan migrasi berjalan aditif.

### Kompromi / Trade-off
- Selama `DATABASE_URL` masih memakai `imam`, penegakan RLS di runtime MTMS tetap ditopang oleh RBAC+SBAC aplikasi sampai integrasi `mtms_app` + GUC `app.*` selesai.
- Saat integrasi SSO lintas MTMS–NEXIS dibangun nanti, migrasi khusus perlu memberikan `nexis_app` akses terkontrol pada objek `auth.*` yang dibutuhkan tanpa membuka kolom rahasia seperti MFA secret.

## 4. Alternatif yang Dipertimbangkan (Alternatives Considered)
- **Menurunkan `imam` langsung dari `rolsuper`**: Ditolak karena `017` mensyaratkan GUC `app.*` yang belum dikirim oleh `db.ts` MTMS/NEXIS maupun Better Auth, sehingga langsung memutus login dan worker produksi.
- **Satu role non-superuser bersama untuk MTMS dan NEXIS**: Ditolak karena prinsip *least privilege* menuntut NEXIS tidak memiliki izin tulis atas stok dan transaksi material MTMS.
