#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/deployment-common.sh
deployment_config
require_docker
assert_local_project
name="ex-commander-$(date -u +%Y%m%dT%H%M%SZ)-$(openssl rand -hex 4).rcmb"
was_running=$(docker compose ps --status running -q server)
if [[ -n "$was_running" ]]; then docker compose stop server; fi
restart_original() { if [[ -n "$was_running" ]]; then docker compose up -d --no-build server >/dev/null; fi; }
trap restart_original EXIT
docker compose run --rm --no-deps server node apps/server/dist/cli.js backup "/backups/$name"
printf 'Encrypted backup: backups/%s\n' "$name"
