#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
name="remote-commander-$(date -u +%Y%m%dT%H%M%SZ).rcmb"
was_running=$(docker compose ps --status running -q server)
if [[ -n "$was_running" ]]; then docker compose stop server; fi
restart_original() { if [[ -n "$was_running" ]]; then docker compose up -d server >/dev/null; fi; }
trap restart_original EXIT
docker compose run --rm --no-deps server node apps/server/dist/cli.js backup "/backups/$name"
printf 'Encrypted backup: backups/%s\n' "$name"
