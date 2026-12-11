# ADR-002 · Verifikasi integrasi Better Auth

**Status** · Integrasi dasar terverifikasi pada PostgreSQL 18 dan NestJS/Express. Fase 01 masih berlangsung.

Supertest menjalankan bootstrap NestJS yang sama dengan aplikasi. Handler Better Auth 1.7.30 dipasang pada `/api/auth/{*path}` sebelum Nest mendaftarkan parser JSON. Tes memverifikasi bahwa `/api/v1/foundation/echo` tetap menerima JSON. Better Auth menggunakan adapter Drizzle 1.7.30 bersama Drizzle ORM 0.45.4. Konfigurasi uji Better Auth memakai ES modules dan mengimpor hasil build NestJS.

| Area | Hasil yang diverifikasi |
|---|---|
| Registrasi dan email | `POST /api/auth/sign-up/email` membuat akun dengan UUIDv7. Login ditolak sampai tautan `/api/auth/verify-email` dari mock dibuka. |
| Cookie dan sesi | `POST /api/auth/sign-in/email` memberi cookie host-only dengan HttpOnly, Secure dan SameSite=Lax pada origin HTTPS. `GET /api/auth/get-session` membaca sesi PostgreSQL dengan UUIDv7 dan FK akun. `POST /api/auth/revoke-session` membuat cookie sesi lama kehilangan akses. |
| Kata sandi | Hash Argon2id tersimpan dan login menolak kata sandi yang salah. |
| CSRF | Permintaan registrasi dengan origin yang tidak dipercaya ditolak. |
| Reset | `POST /api/auth/request-password-reset` memberi respons umum yang sama untuk email yang terdaftar dan belum terdaftar. Mock hanya menerima pengiriman untuk akun terdaftar. |

Jalankan `pnpm build` lalu `pnpm test:auth-spike` dengan `AUTH_SPIKE_DATABASE_URL` yang menunjuk database uji terisolasi. CI menjalankan skrip ini menggunakan service PostgreSQL khusus. Skema dan konfigurasi spike berada di `test/auth-spike/` serta hanya memproses data sintetis.

Sebelum aktivasi runtime, validasi pencarian login dan verifikasi email pada rancangan vault dengan lookup HMAC dan data kontak terenkripsi sesuai SRS. Lanjutkan siklus reset lengkap, penggantian kontak, OTP GOWA, izin dan audit vault, MFA staf, dan alur web. Seluruh checklist fase membutuhkan bukti terpisah.
