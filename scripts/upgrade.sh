#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/deployment-common.sh
[[ $# == 2 && "$1" == --image ]] || { echo 'Usage: bash scripts/upgrade.sh --image ghcr.io/xzcode/ex-commander:VERSION' >&2; exit 2; }
next=$2
is_official_image "$next" || { echo 'Use an explicit official version tag or digest.' >&2; exit 2; }
deployment_config
[[ "$DEPLOY_MODE" == image ]] || { echo 'For a source deployment, back up before checking out a new verified version.' >&2; exit 1; }
[[ "$next" != "$DEPLOY_IMAGE" ]] || { echo 'Already configured with this reference.'; exit 0; }
# A caller-exported old reference would override the newly persisted configuration.
if printenv RCM_IMAGE >/dev/null; then echo 'Unset RCM_IMAGE before upgrading.' >&2; exit 1; fi
timeout=$(wait_timeout)
require_docker
assert_local_project
# Fetch the replacement first, while the current controller is still available.
RCM_IMAGE="$next" docker compose pull server
bash scripts/backup.sh
umask 077
previous=$(mktemp .env.previous.XXXXXX)
tmp=$(mktemp .env.upgrade.XXXXXX)
trap 'rm -f "$tmp" "$previous"' EXIT
cp .env "$previous"
awk -v image="$next" 'index($0,"RCM_IMAGE=")==1 {print "RCM_IMAGE=" image; next} {print}' .env > "$tmp"
mv -f "$previous" .env.previous
mv -f "$tmp" .env
if ! docker compose up -d --no-build --wait --wait-timeout "$timeout"; then
  docker compose stop server || true
  echo 'Upgrade did not pass health checks. Controller stopped; the pre-upgrade backup and .env.previous are preserved.' >&2
  echo 'Inspect the failure. Do not downgrade across schema changes without restoring a compatible backup.' >&2
  exit 1
fi
printf '%s\n' 'Image upgrade passed Compose health checks. Verify HTTPS and remote-host access separately.' 'Previous configuration: .env.previous. Preserve the encrypted backup and key material.'
