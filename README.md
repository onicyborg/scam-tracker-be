# ScamTracker BE

NestJS/Express API, Drizzle migrations and the local multi-service environment.

Use Node.js 24.24.0 and pnpm 10.33.1. Run `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck`, `pnpm build` and `pnpm test`.

For local development, set up a private `.env` based on `.env.example` and start PostgreSQL and Redis. Run `pnpm run start:dev` to compile TypeScript and restart the API on port 3001 after successful changes. In the frontend repo, set `API_ORIGIN=http://127.0.0.1:3001` in `.env.local` and run `pnpm run dev`. If account verification is enabled, set `APP_ORIGIN` in the backend to the exact frontend URL, such as `http://127.0.0.1:3000`.

Clone FE, BE and worker as sibling directories. From `deploy/`, run `docker compose -p scamtracker-phase00 up -d --build`, then `./smoke.sh`. Web is on 127.0.0.1:18080 and the public API on 127.0.0.1:18081. Health and job submission use a separate internal listener on port 3002. Compose only uses synthetic credentials and mock provider settings. Stop the environment with `docker compose -p scamtracker-phase00 down`.

CI publishes OpenAPI and v1 contract fixtures as an artifact. FE and worker pin the respective JSON contract, and the cross-repo smoke verifies both copies. Use `DATABASE_URL_UNPOOLED` for migrations when the runtime URL uses a pooler.

## Account verification

Set `ACCOUNT_AUTH_ENABLED=true` and `APP_ORIGIN` to the browser origin. Generate separate private values for `AUTH_SECRET`, `AUTH_EMAIL_ENCRYPTION_KEY`, `AUTH_EMAIL_LOOKUP_KEY` and `OTP_HMAC_SECRET`. Use 32 random bytes encoded as hex for each key. The public API runtime keeps its existing database role and auth uses `VAULT_DATABASE_URL` with a dedicated login.

Run `pnpm db:migrate-vault` with the dedicated migration role in `VAULT_MIGRATION_DATABASE_URL`. The role that applies migrations owns the tables. Create a separate login for runtime, then apply `deploy/vault-grants.sql` with `psql -v vault_role=<runtime-role> -f deploy/vault-grants.sql` using the migration identity. Keep ordinary app and worker roles outside the vault role. Keep role provisioning and credentials in private deployment configuration.

For local browser QA use `EMAIL_PROVIDER=mock` and `OTP_PROVIDER=mock` and set the two mock output paths to files in a private test directory. Use a disposable database and synthetic contacts. The production adapters use Resend and GOWA. Provider smoke tests belong to Phase 05. Both auth and account endpoints use the frontend origin. The FE forwards those requests to its configured API origin.

After `pnpm build`, run `pnpm test:auth-spike` with `VAULT_MIGRATION_DATABASE_URL`, `AUTH_SPIKE_DATABASE_URL`, and `AUTH_SPIKE_REDIS_URL` pointing to disposable services.

### Manual staff MFA recovery

If both the authenticator and recovery codes are lost, the project owner verifies identity out of band using their staff records. In one transaction using the vault operator role, lock that user's account, record a recovery audit entry with the operator identity, delete the user's factor and sessions, and set `two_factor_enabled` to false. Identify the target using the verified account ID. The staff member signs in, enrolls a new authenticator and stores the newly issued recovery codes. Verify a fresh authenticator code before restoring access to vault actions. The runtime DB role can insert audit entries and can read role assignments. The operator controls changes to staff roles.

## Public checker

Run `pnpm db:migrate` before enabling the checker. Set `IDENTIFIER_HMAC_KEY` to 32 random bytes encoded as hex in private runtime configuration. Use a distinct key for each environment. If the application role is separate from the migration role, run `deploy/checker-grants.sql` with the migration identity and set its `app_role` psql variable.

The checker returns approved projections only. Test fixtures belong in disposable environments. To run the integration test, set `DATABASE_URL` and `CHECKER_TEST_DATABASE_URL` to the same disposable PostgreSQL database and `CHECKER_TEST_REDIS_URL` to its test Redis, then run `pnpm build` and `pnpm test:checker`.

`CHECKER_REQUESTS_PER_MINUTE` defaults to 60 requests per socket peer. Configure client-level limits at trusted ingress before public rollout. The backend ignores forwarded client IP headers for this limit. See [ADR-004](docs/ADR-004-qris-checker.md) for the supported QRIS mapping.

## Private reports and evidence

Apply the application and vault migrations before setting `REPORTS_ENABLED=true` in private configuration. Account auth, the identifier HMAC key, Redis, and the R2 S3 settings are required. Use `EVIDENCE_PREFIX=dev/` for shared development storage. Apply `deploy/reports-grants.sql` as the migration role with `app_role` and `evidence_role` psql variables. The worker role only needs application-side evidence and outbox grants.

Upload intents expire after five minutes. The API accepts a bounded PUT at the authenticated, same-origin URL returned with the intent, then writes to a private conditional R2 key. The owner requests completion before scanning. Clean originals and moderator redactions are delivered as authorized attachment links with a 60-second expiry. PDF originals stay private and remain eligible for a safe summary during moderation.

For backend integration tests, use a disposable PostgreSQL database, apply both migrations, build, and run `REPORT_TEST_DATABASE_URL=… node --test test/reports/*.test.mjs`. Reports record the draft expiry and reminder timestamps. Phase 04 owns reminder delivery, legal-hold workflows and public publication approval.

## Moderation and operations

Apply the application migrations and `deploy/operations-grants.sql` before enabling `OPERATIONS_ENABLED=true` with reports enabled. Assign staff roles through the authorized vault operator. Review requires a verified account, MFA, and the moderator or super-admin role. Audit, privacy decisions, contribution settings, and holds require a super admin.

Configure `TURNSTILE_SECRET_KEY` with the frontend site key in environments using Turnstile. The API checks the hostname and action when verifying tokens. Run operations integration tests with `REPORT_TEST_DATABASE_URL` and `CHECKER_TEST_REDIS_URL` pointed at disposable services. The draft retention worker is separately enabled with `DRAFT_RETENTION_ENABLED=true` and the restricted evidence role. Submitted-report retention can be evaluated with a versioned test policy. Production retention durations and deletion require an approved policy.

## Private investigation cases

Run the application migration, then apply `deploy/cases-grants.sql` as the migration role with the `app_role` psql variable. Keep the vault on its separate connection. The worker needs no case permissions. The web origin must route the authenticated `/socket.io` WebSocket to the same API instance that handles case mutations. The existing Nginx web host already has this route. Keep one API replica for live case delivery until a shared Socket.IO adapter is introduced.

Set `CASE_TEST_DATABASE_URL` to a disposable database with application and vault migrations, then run `node --test test/cases/*.test.mjs` after building. Local API ports default to 3001 and 3002 and can be overridden with `API_PORT` and `INTERNAL_PORT`. Use `API_BIND_HOST=127.0.0.1` for an isolated host preview.

Snapshots retain proposals and revisions. Access always uses current case membership and current source permissions. Linking a report or evidence changes neither its ACL nor the original record. Before rollback, switch web and API back to the prior versions together and preserve the additive case tables so the saved snapshots remain available when re-enabled.

## Forum, peta, dan ekspor

Jalankan migrasi aplikasi lalu `deploy/phase07-grants.sql` sebagai role migrasi. Menerbitkan laporan pertama membuat kejadian mandiri dengan wilayah belum diketahui. Moderator dapat menggabungkan laporan dan mengubah wilayah dengan alasan yang masuk audit. Tanggal publikasi pertama tetap berasal dari riwayat persetujuan laporan. Agregat publik hanya memakai publikasi yang masih eligible. Referensi distrik dan batas peta mengikuti ADR-006 di workspace dokumentasi.

Forum menerima teks biasa. Kiriman yang terindikasi berisiko masuk review, termasuk revisi dan kutipan. Diskusi privat tetap memerlukan keanggotaan kasus, termasuk saat ditinjau moderator.

Untuk ekspor, pasang rahasia `EXPORT_WORKER_TOKEN` yang sama di API dan worker. API memakai bucket privat yang sudah dikonfigurasi untuk laporan. `EXPORT_INTERNAL_ORIGIN` di worker mengarah ke listener internal API, misalnya `http://api:3002` pada jaringan Compose. Jangan publikasikan listener internal. Worker menerima ID pekerjaan dari Redis dan mendapat scope objek dari API internal setelah ACL diperiksa ulang. API mengaudit dan menerbitkan tautan 60 detik setelah memeriksa ulang akses pemohon.

Atur lifecycle R2 pada prefix `exports/` dan `dev/exports/` sesuai kebijakan rilis. Permintaan ekspor kedaluwarsa setelah 24 jam pada API. Untuk rollback, rilis kembali image API, FE, dan worker yang kompatibel serta pertahankan tabel dan objek privat untuk pemulihan.
