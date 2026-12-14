#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/deployment-common.sh
deployment_config
for arg in "$@"; do
  case "$arg" in
    --tls) [[ "$DEPLOY_FILES" == *:compose.tls.yaml ]] || { echo 'Persist the TLS overlay in .env first.' >&2; exit 1; } ;;
    --image) [[ "$DEPLOY_MODE" == image ]] || { echo 'Persist the image overlay and RCM_IMAGE in .env first.' >&2; exit 1; } ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done
timeout=$(wait_timeout)
require_docker
assert_local_project
if [[ "$DEPLOY_MODE" == image ]]; then
  docker compose pull server
  docker compose up -d --no-build --wait --wait-timeout "$timeout"
else
  docker compose up -d --build --wait --wait-timeout "$timeout"
fi
printf '%s\n' 'Compose services are running and configured health checks passed.' 'For HTTPS, separately verify the external certificate and configured origin. No SSH targets were automatically contacted.'
