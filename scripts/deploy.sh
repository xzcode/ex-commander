#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -f .env && -s secrets/master_key && -f package-lock.json ]] || { echo 'Run scripts/init.sh, configure .env, and use a release with package-lock.json.' >&2; exit 1; }
if [[ "${1:-}" == --tls ]]; then
  echo 'For HTTPS set COMPOSE_FILE=compose.yaml:compose.tls.yaml, MCP_DOMAIN and PUBLIC_URL in .env before continuing.'
  grep -q '^COMPOSE_FILE=compose.yaml:compose.tls.yaml$' .env || { echo 'Persist the TLS Compose selection in .env so backup/restart scripts use the same configuration.' >&2; exit 1; }
fi
docker compose config --quiet
docker compose up -d --build
printf '%s\n' 'Containers requested. Check docker compose ps and /health/ready before using the service.' 'No SSH targets were automatically contacted.'
