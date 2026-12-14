#!/usr/bin/env bash
# Shared helpers; never execute or source the operator's .env.
read_setting() {
  awk -v key="$1" 'index($0,key "=")==1 {if (++n>1) exit 2; value=substr($0,length(key)+2)} END {if (n>1) exit 2; if(n==1) print value}' .env
}
check_override() {
  local value
  if value=$(printenv "$1"); then
    [[ "$value" == "$2" ]] || { echo "$1 overrides the persisted deployment configuration; unset it first." >&2; return 1; }
  fi
}
deployment_config() {
  [[ -f .env && ! -L .env && -s secrets/master_key ]] || { echo 'Run scripts/init.sh or scripts/install.sh first.' >&2; return 1; }
  DEPLOY_FILES=$(read_setting COMPOSE_FILE)
  DEPLOY_FILES=${DEPLOY_FILES:-compose.yaml}
  DEPLOY_PROJECT=$(read_setting COMPOSE_PROJECT_NAME)
  DEPLOY_PROJECT=${DEPLOY_PROJECT:-remote-commander}
  DEPLOY_IMAGE=$(read_setting RCM_IMAGE)
  case "$DEPLOY_FILES" in
    compose.yaml|compose.yaml:compose.tls.yaml) DEPLOY_MODE=source ;;
    compose.yaml:compose.image.yaml|compose.yaml:compose.image.yaml:compose.tls.yaml) DEPLOY_MODE=image ;;
    *) echo 'Unsupported COMPOSE_FILE selection; use the documented persistent overlays.' >&2; return 1 ;;
  esac
  [[ "$DEPLOY_PROJECT" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { echo 'Invalid Compose project name.' >&2; return 1; }
  check_override COMPOSE_FILE "$DEPLOY_FILES"
  check_override COMPOSE_PROJECT_NAME "$DEPLOY_PROJECT"
  check_override RCM_IMAGE "$DEPLOY_IMAGE"
  if [[ "$DEPLOY_MODE" == image ]]; then
    [[ -n "$DEPLOY_IMAGE" ]] || { echo 'RCM_IMAGE is required for image deployments.' >&2; return 1; }
  else
    [[ -f package-lock.json && -f Dockerfile ]] || { echo 'Source deployment requires the checked-in lockfile and Dockerfile.' >&2; return 1; }
  fi
}
require_docker() {
  docker compose version >/dev/null
  docker compose config --quiet
}
assert_local_project() {
  local ids id owner here
  here=$(pwd -P)
  ids=$(docker compose ps --all --quiet)
  for id in $ids; do
    owner=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$id")
    [[ "$owner" == "$here" ]] || { echo "Compose project is already owned by another directory: $owner. Choose a distinct project name." >&2; return 1; }
  done
}
is_official_image() {
  # Explicit version (not latest) or immutable digest. Mirrors can be configured manually.
  [[ "$1" =~ ^ghcr\.io/xzcode/ex-commander:([0-9]+\.[0-9]+\.[0-9]+)(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$ ||
     "$1" =~ ^ghcr\.io/xzcode/ex-commander@sha256:[0-9a-f]{64}$ ]]
}
valid_port() {
  [[ "$1" =~ ^[1-9][0-9]{0,4}$ ]] && (( 10#$1 <= 65535 ))
}
valid_hostname() {
  [[ "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ && ${#1} -le 253 ]]
}
wait_timeout() {
  local value=${RCM_WAIT_TIMEOUT:-180}
  [[ "$value" =~ ^[1-9][0-9]{0,4}$ ]] || { echo 'Invalid RCM_WAIT_TIMEOUT.' >&2; return 1; }
  printf '%s\n' "$value"
}
