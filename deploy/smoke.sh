#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
compose() {
  docker compose -p scamtracker-phase00 "$@"
}

cmp ../contracts/echo-v1.json ../../scam-tracker-fe/contracts/echo-v1.json
cmp ../contracts/smoke-v1.json ../../scam-tracker-worker/contracts/smoke-v1.json
compose exec -T api node dist/src/migrate.js app
compose exec -T api node dist/src/db-check.js
compose exec -T postgres psql -U scamtracker -d scamtracker -Atc 'select postgis_version()'
compose exec -T api node -e '
  async function main() {
    const ready = await fetch("http://127.0.0.1:3002/internal/health/ready");
    if (!ready.ok) throw new Error("API not ready");
    const response = await fetch("http://127.0.0.1:3002/internal/foundation/smoke", { method: "POST" });
    if (!response.ok) throw new Error("enqueue failed");
    const { requestId, jobId } = await response.json();
    if (requestId !== jobId) throw new Error("missing correlation");
    const { Queue } = require("bullmq");
    const queue = new Queue("foundation", { connection: { host: "redis" } });
    try {
      for (let attempt = 0; attempt < 30; attempt++) {
        const job = await queue.getJob(jobId);
        if (job && await job.getState() === "completed") {
          if (job.returnvalue.requestId !== requestId || job.returnvalue.version !== 1) throw new Error("invalid worker result");
          console.log(JSON.stringify({ requestId, jobId, state: "completed" }));
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      throw new Error("worker did not complete the job");
    } finally {
      await queue.close();
    }
  }
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
'
curl --fail --silent --show-error http://127.0.0.1:18080/api/foundation
printf '\n'
test "$(curl --silent --output /dev/null --write-out '%{http_code}' http://127.0.0.1:18081/internal/health/ready)" = 404
