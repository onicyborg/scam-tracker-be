#!/usr/bin/env bash
# Smoke check for the local compose stack (deploy/compose.yaml). Synthetic data only.
set -euo pipefail
cd "$(dirname "$0")"
compose() { docker compose -p scamtracker-v3 "$@"; }

compose exec -T api node -e '
  fetch("http://127.0.0.1:3002/internal/health/ready").then(r => { if (!r.ok) throw new Error("API not ready"); console.log("api ready"); })
    .catch(error => { console.error(error.message); process.exitCode = 1; });
'
curl --fail --silent --show-error http://127.0.0.1:18080/api/v1/stats
printf '\n'
curl --fail --silent --show-error -X POST -H 'Content-Type: application/json' -H 'Origin: http://localhost:18080' \
  -d '{"type":"BANK","provider":"bca","value":"1234567890"}' http://127.0.0.1:18080/api/v1/checks
printf '\n'
test "$(curl --silent --output /dev/null --write-out '%{http_code}' http://127.0.0.1:18081/internal/health/ready)" = 404
