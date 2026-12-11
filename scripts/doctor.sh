#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose config --quiet
docker compose run --rm --no-deps server node apps/server/dist/cli.js doctor
