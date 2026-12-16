#!/usr/bin/env bash
set -euo pipefail
umask 077
cd /opt/scamtracker
case "${1:-}" in
  api) image=ghcr.io/onicyborg/scam-tracker-be ;;
  web) image=ghcr.io/onicyborg/scam-tracker-fe ;;
  *) exit 2 ;;
esac
read -r digest
read -r registry_user
read -r registry_token
[[ $digest =~ ^sha256:[a-f0-9]{64}$ && $registry_user =~ ^[a-zA-Z0-9_-]+$ ]]
exec 9>release.lock
flock 9
export DOCKER_CONFIG
DOCKER_CONFIG=$(mktemp -d)
trap 'rm -rf "$DOCKER_CONFIG"' EXIT
printf '%s' "$registry_token" | docker login ghcr.io -u "$registry_user" --password-stdin >/dev/null
unset registry_token
docker pull "$image@$digest"
printf '%s\n' "$image@$digest" > "$1.image"
if [[ ! -s api.image || ! -s web.image ]]; then
  echo 'Image ready. Waiting for the other repository to publish its image.'
  exit 0
fi
if [[ ! -s api.env ]]; then
  echo 'Provision /opt/scamtracker/api.env before releasing.' >&2
  exit 1
fi
{
  printf 'SCAMTRACKER_API_IMAGE=%s\n' "$(cat api.image)"
  printf 'SCAMTRACKER_WEB_IMAGE=%s\n' "$(cat web.image)"
  printf 'SCAMTRACKER_API_ENV_FILE=/opt/scamtracker/api.env\n'
} > release.next
compose() {
  local env_file=$1
  shift
  docker compose -p scamtracker-v3 -f compose.release.yaml --env-file "$env_file" "$@"
}
compose release.next pull redis clamav
if compose release.next up -d --pull never --wait --wait-timeout 240 &&
   curl -fsS --max-time 10 http://127.0.0.1:18080/api/v1/stats >/dev/null &&
   [[ $(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' http://127.0.0.1:18081/internal/health/ready) == 404 ]]; then
  mv release.next release.env
else
  echo 'Readiness or smoke failed.' >&2
  if [[ -s release.env ]]; then
    compose release.env up -d --pull never --wait --wait-timeout 240
  else
    compose release.next down
  fi
  exit 1
fi
