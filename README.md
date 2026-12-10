# ScamTracker BE

NestJS/Express API, Drizzle migrations and the local multi-service environment.

Use Node.js 24.14.1 and pnpm 10.33.1. Run `pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm typecheck`, `pnpm build` and `pnpm test`.

Clone FE, BE and worker as sibling directories. From `deploy/`, run `docker compose -p scamtracker-phase00 up -d --build`, then `./smoke.sh`. Web is on 127.0.0.1:18080 and the public API on 127.0.0.1:18081. Health and job submission use a separate internal listener on port 3002. Compose only uses synthetic credentials and mock provider settings. Stop the environment with `docker compose -p scamtracker-phase00 down`.

CI publishes OpenAPI and v1 contract fixtures as an artifact. FE and worker pin the respective JSON contract, and the cross-repo smoke verifies both copies. Use `DATABASE_URL_UNPOOLED` for migrations when the runtime URL uses a pooler.
