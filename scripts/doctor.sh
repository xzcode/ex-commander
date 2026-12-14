#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/deployment-common.sh
deployment_config
require_docker
assert_local_project
docker compose config --quiet
docker compose run --rm --no-deps server node apps/server/dist/cli.js doctor
