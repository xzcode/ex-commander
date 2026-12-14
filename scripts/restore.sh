#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/deployment-common.sh
deployment_config
require_docker
assert_local_project
file="${1:-}"
[[ -f "$file" && "$file" == backups/*.rcmb && "$file" != *..* ]] || { echo 'Usage: bash scripts/restore.sh backups/file.rcmb [--replace]' >&2; exit 1; }
flags=()
if [[ "${2:-}" == --replace ]]; then
  # Obtain a fresh safety backup before replacing any configured collection.
  bash scripts/backup.sh
  flags=(--replace)
fi
docker compose stop server
docker compose run --rm --no-deps server node apps/server/dist/cli.js restore "/backups/$(basename "$file")" "${flags[@]}" || {
  echo 'Restore failed. Controller remains stopped. Inspect the error and restore the safety backup if needed.' >&2
  exit 1
}
docker compose up -d --no-build server
printf '%s\n' 'Restore complete; remote operations remain disabled by maintenance mode.' 'Log in, verify configuration and trusted host fingerprints, then explicitly leave maintenance mode.'
