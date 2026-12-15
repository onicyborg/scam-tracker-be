# ScamTracker BE

API NestJS/Express, worker latar belakang, dan migrasi Drizzle untuk ScamTracker v3. Kontrak produk ada di `docs/PRD.md` dan `docs/SRS.md` pada workspace utama.

Gunakan Node.js 24 dan pnpm 10. Perintah dasar: `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm test`.

## Struktur

| Folder | Isi |
|---|---|
| `src/core` | Error, rate limit (Redis, fail closed), penyimpanan berkas (R2 atau lokal), identitas aktor dan level verifikasi. |
| `src/domain` | Laporan dan canvas informasi, cek tujuan, peta, diskusi, unggahan, moderasi, notifikasi, ekspor, akun dan persona. |
| `src/worker` | Pemindaian berkas (ClamAV + re-encode gambar), render PDF, dan pembersihan. Berjalan dari image yang sama dengan API. |
| `src/routes.ts` | Seluruh endpoint `/api/v1`. Better Auth ada di `/api/auth`, verifikasi WhatsApp dan sesi di `/api/v1/me/*`. |
| `drizzle`, `drizzle-vault` | Migrasi skema `public` dan `identity_vault`. |

Worker memakai antrean berbasis tabel PostgreSQL (`FOR UPDATE SKIP LOCKED`), jadi tidak ada BullMQ dan repo `scam-tracker-worker` tidak dipakai lagi.

## Menjalankan lokal

1. Siapkan PostgreSQL 18, Redis, dan ClamAV (atau `SCANNER=none` khusus lokal).
2. Salin `.env.example` menjadi `.env` lalu isi. Untuk QA pakai `EMAIL_PROVIDER=mock`, `OTP_PROVIDER=mock`, dan `STORAGE_DRIVER=local`.
3. `pnpm build && pnpm db:migrate`.
4. `pnpm start:dev` menjalankan API (port 3001, internal 3002) sekaligus worker pemindai berkas. Tanpa worker, bukti unggahan tertahan di status `PENDING`. Pakai `pnpm start:dev:api` bila hanya butuh API.
   ClamAV lokal dari container (`podman run -d --name st-clamav -p 127.0.0.1:13310:3310 docker.io/clamav/clamav:1.4`) butuh `CLAMAV_PORT=13310` dan sekitar satu menit untuk memuat signature.
5. Di repo frontend isi `API_ORIGIN=http://127.0.0.1:3001` lalu `pnpm dev`. `APP_ORIGIN` backend harus sama persis dengan origin browser.

Tautan verifikasi email dan kode OTP mock ditulis sebagai JSON per baris ke `AUTH_MOCK_MAIL_FILE` dan `AUTH_MOCK_PHONE_FILE`.

Untuk stack lengkap dengan data sintetis: dari `deploy/` jalankan `docker compose -p scamtracker-v3 up -d --build`, lalu `./smoke.sh`.

## Reset database

`pnpm db:reset` menghapus seluruh skema ScamTracker (`public`, `identity_vault`, dan riwayat migrasi) lalu menerapkan migrasi v3 dari nol. Perintah ini memerlukan role pemilik tabel di `MIGRATION_DATABASE_URL`, bukan role runtime. Setelah reset, berikan hak akses role runtime:

```bash
psql "$MIGRATION_DATABASE_URL" -v app_role=<role-app> -v vault_role=<role-vault> -f deploy/grants.sql
```

Staf ditetapkan lewat `pnpm seed:staff <alias> MODERATOR|SUPER_ADMIN|NONE`. Hak staf aktif setelah akun tersebut mengaktifkan MFA.

## Tes integrasi

`pnpm test:integration` menjalankan alur lengkap API (daftar, verifikasi, laporan, cek, usulan informasi, diskusi, ekspor PDF, peta, moderasi) lewat Supertest pada aplikasi Nest yang sama. Tes mereset database di `TEST_DATABASE_URL`, jadi selalu arahkan ke database sekali pakai. `TEST_REDIS_URL` memakai Redis uji (contoh `redis://127.0.0.1:6379/9`).

## Pemulihan MFA staf

Jika authenticator dan kode pemulihan hilang, pemilik proyek memverifikasi identitas di luar sistem. Dalam satu transaksi dengan role operator vault, hapus faktor dan sesi pengguna, set `two_factor_enabled` ke false, dan catat audit. Staf lalu masuk dan mendaftarkan authenticator baru sebelum akses staf dipulihkan.
