# ADR-002 · Verifikasi integrasi Better Auth

**Status** · Integrasi dasar terverifikasi pada PostgreSQL 18 dan NestJS/Express. Implementasi memakai bootstrap yang sama untuk runtime dan Supertest.

Supertest menjalankan bootstrap NestJS yang sama dengan aplikasi. Handler Better Auth 1.7.30 dipasang pada `/api/auth/{*path}` sebelum Nest mendaftarkan parser JSON. Tes memverifikasi bahwa `/api/v1/foundation/echo` tetap menerima JSON. Better Auth menggunakan adapter Drizzle 1.7.30 bersama Drizzle ORM 0.45.4. Konfigurasi uji Better Auth memakai ES modules dan mengimpor hasil build NestJS.

| Area | Hasil yang diverifikasi |
|---|---|
| Registrasi dan email | `POST /api/auth/sign-up/email` membuat akun dengan UUIDv7. Login ditolak sampai tautan `/api/auth/verify-email` dari mock dibuka. |
| Cookie dan sesi | `POST /api/auth/sign-in/email` memberi cookie host-only dengan HttpOnly, Secure dan SameSite=Lax pada origin HTTPS. `GET /api/auth/get-session` membaca sesi PostgreSQL dengan UUIDv7 dan FK akun. `POST /api/auth/revoke-session` membuat cookie sesi lama kehilangan akses. |
| Kata sandi | Hash Argon2id tersimpan dan login menolak kata sandi yang salah. |
| CSRF | Permintaan registrasi dengan origin yang tidak dipercaya ditolak. |
| Reset | `POST /api/auth/request-password-reset` memberi respons umum yang sama untuk email yang terdaftar dan belum terdaftar. Mock hanya menerima pengiriman untuk akun terdaftar. |

CI menjalankan tes auth dan kontak pada PostgreSQL dan Redis terisolasi. Tes memakai provider mock dan data sintetis. Migrasi role vault dan cara menjalankan tes dijelaskan di README.

## Penyimpanan dan akses identitas

Lookup email menggunakan HMAC. Alamat email dan nomor WhatsApp disimpan dengan AES-256-GCM, nonce acak dan konteks autentikasi. Akses vault memakai role database tersendiri. Mutasi staff memakai izin eksplisit dan akses identitas meminta kata sandi, TOTP serta alasan terstruktur. Audit menyimpan aktor, target, alasan dan waktu tanpa kontak maupun kredensial.

Validasi API mencakup reset sekali pakai, OTP paralel dan kedaluwarsa, penggantian nomor dan email, pencabutan sesi, pembatasan akses vault, pemulihan MFA, serta pembatasan Redis atomik. Pengiriman nyata Resend dan GOWA dari deployment diuji pada Fase 05.
