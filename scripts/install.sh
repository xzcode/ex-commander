#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/deployment-common.sh
usage() {
  cat <<'EOF'
Usage: bash scripts/install.sh [--source | --image ghcr.io/xzcode/ex-commander:VERSION]
       [--port PORT] [--project NAME] [--tls-domain HOST | --proxy-origin HTTPS_ORIGIN]
       [--configure-only]
Creates a NEW deployment only; existing configurations are never overwritten.
For an existing installation use scripts/deploy.sh or scripts/upgrade.sh.
EOF
}
mode=source; image=; port=3100; project=ex-commander; tls=; proxy=; configure_only=false
while (($#)); do
  case "$1" in
    --source) mode=source; image=; shift ;;
    --image|--port|--project|--tls-domain|--proxy-origin)
      [[ $# -ge 2 && -n "$2" ]] || { usage >&2; exit 2; }
      case "$1" in
        --image) mode=image; image=$2 ;;
        --port) port=$2 ;;
        --project) project=$2 ;;
        --tls-domain) tls=$2 ;;
        --proxy-origin) proxy=$2 ;;
      esac
      shift 2 ;;
    --configure-only) configure_only=true; shift ;;
    --help|-h) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
valid_port "$port" || { echo 'Invalid loopback port.' >&2; exit 2; }
[[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || { echo 'Invalid Compose project name.' >&2; exit 2; }
[[ -z "$tls" || -z "$proxy" ]] || { echo 'Select only one HTTPS mode.' >&2; exit 2; }
origin="http://localhost:$port"; files=compose.yaml; reverse_proxy=false
if [[ "$mode" == image ]]; then
  is_official_image "$image" || { echo 'Use an explicit official version tag or sha256 digest; latest is not supported.' >&2; exit 2; }
  files="$files:compose.image.yaml"
fi
if [[ -n "$tls" ]]; then
  valid_hostname "$tls" || { echo 'Invalid TLS hostname.' >&2; exit 2; }
  origin="https://$tls"; files="$files:compose.tls.yaml"; reverse_proxy=true
elif [[ -n "$proxy" ]]; then
  [[ "$proxy" =~ ^https://([A-Za-z0-9.-]+)(:([0-9]+))?$ ]] || { echo 'Use an HTTPS origin without paths, query, or credentials.' >&2; exit 2; }
  proxy_host=${BASH_REMATCH[1]}; proxy_port=${BASH_REMATCH[3]:-}
  valid_hostname "$proxy_host" && { [[ -z "$proxy_port" ]] || valid_port "$proxy_port"; } || { echo 'Invalid proxy origin.' >&2; exit 2; }
  origin="$proxy"; reverse_proxy=true
fi
for path in .env secrets backups; do
  [[ ! -e "$path" && ! -L "$path" ]] || { echo "Existing $path found; refusing to initialize over an existing deployment." >&2; exit 1; }
done
# Validate inherited identity settings before writing any files.
check_override COMPOSE_FILE "$files"
check_override COMPOSE_PROJECT_NAME "$project"
check_override RCM_IMAGE "$image"
if [[ "$configure_only" == false ]]; then docker compose version >/dev/null; fi
bash scripts/init.sh
uid=$(read_setting RCM_UID); gid=$(read_setting RCM_GID)
umask 077
tmp=$(mktemp .env.install.XXXXXX)
trap 'rm -f "$tmp"' EXIT
{
  printf 'COMPOSE_PROJECT_NAME=%s\nCOMPOSE_FILE=%s\nPUBLIC_URL=%s\nPORT=%s\n' "$project" "$files" "$origin" "$port"
  printf 'RCM_UID=%s\nRCM_GID=%s\nBOOTSTRAP_USERNAME=admin\nOAUTH_REDIRECT_HOSTS=\nREVERSE_PROXY=%s\n' "$uid" "$gid" "$reverse_proxy"
  [[ -z "$image" ]] || printf 'RCM_IMAGE=%s\n' "$image"
  [[ -z "$tls" ]] || printf 'MCP_DOMAIN=%s\n' "$tls"
} > "$tmp"
mv -f "$tmp" .env
printf 'Deployment configured: %s (%s)\n' "$origin" "$mode"
if [[ "$configure_only" == false ]]; then bash scripts/deploy.sh; fi
