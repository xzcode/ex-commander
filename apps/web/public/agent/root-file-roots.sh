#!/usr/bin/env bash
# Explicit opt-in to controller-managed file roots for an EXISTING Linux root Native Agent.
# Operates on exactly one root-owned pairing; NEVER touches business containers or data.
set -Eeuo pipefail
umask 077
action="${1:-}"
host="${2:-}"
controller="${3:-}"
case "$action" in enable|status|disable) ;; *) echo 'Usage: root-file-roots.sh enable|status|disable <host-id> [https://controller-origin]' >&2; exit 2 ;; esac
[[ "$(uname -s)" == Linux && "$(id -u)" == 0 ]] ||
  { echo 'This script requires an explicitly authorized Linux root terminal.' >&2; exit 2; }
[[ "$host" =~ ^[A-Za-z0-9_-]{1,80}$ ]] || { echo 'Invalid root Agent host ID' >&2; exit 2; }
command -v getent >/dev/null 2>&1 || { echo 'getent required' >&2; exit 2; }
root_home="$(getent passwd 0 | awk -F: 'NR==1{print $6}')"
[[ "$root_home" == /* && -d "$root_home" && ! -L "$root_home" && "$(stat -c %u "$root_home")" == 0 ]] ||
  { echo 'Untrusted root home.' >&2; exit 3; }
base="$root_home/.config/remote-commander-agent"
folder="$base/$host"
starter="$folder/start-agent.mjs"
token="$folder/agent-token"
native="$folder/remote-commander-native.mjs"
marker="$folder/trust-controller-roots"
unit="remote-commander-agent-root-$host.service"
unitfile="/etc/systemd/system/$unit"
for f in "$base" "$folder" "$starter" "$token" "$native"; do
  [[ -e "$f" && ! -L "$f" && "$(stat -c %u "$f")" == 0 ]] ||
    { echo "Missing or untrusted root Agent path: $f" >&2; exit 3; }
  mode="$(stat -c %a "$f")"
  [[ "$mode" =~ ^[0-7]{3,4}$ ]] && (( (8#$mode & 077) == 0 )) ||
    { echo "Root Agent file permission too broad: $f" >&2; exit 3; }
done
[[ -d "$base" && -d "$folder" && -f "$starter" && -f "$token" && -f "$native" ]] ||
  { echo 'Root pairing layout invalid' >&2; exit 3; }
[[ -f "$unitfile" && ! -L "$unitfile" && "$(stat -c %u "$unitfile")" == 0 ]] &&
  grep -Fxq '# Managed by Remote Commander root autostart' "$unitfile" ||
  { echo "No trusted Remote Commander system service for $host" >&2; exit 3; }
if [[ -e "$marker" || -L "$marker" ]]; then
  [[ -f "$marker" && ! -L "$marker" && "$(stat -c %u "$marker")" == 0 ]] &&
    [[ "$(stat -c %a "$marker")" =~ ^[0-7]{3,4}$ ]] &&
    (( (8#$(stat -c %a "$marker") & 077) == 0 )) &&
    grep -Fxq 'RCM_TRUST_CONTROLLER_ROOTS_V1' "$marker" ||
    { echo 'Untrusted root sync marker; refusing to overwrite it' >&2; exit 3; }
fi
if [[ "$action" == status ]]; then
  if [[ -f "$marker" ]]; then echo "Controller host roots: locally enabled for $host"
  else echo "Controller host roots: local root restriction is still active for $host"; fi
  systemctl is-active "$unit" || :
  exit 0
fi
if [[ "$action" == disable ]]; then
  [[ -f "$marker" ]] || { echo 'Already disabled.'; exit 0; }
  read -r -p 'Revert to the original local root restriction? Type DISABLE_ROOT_FILE_SYNC: ' consent
  [[ "$consent" == DISABLE_ROOT_FILE_SYNC ]] || { echo 'Cancelled.'; exit 1; }
  rm -- "$marker"
  if ! systemctl restart "$unit"; then
    printf 'RCM_TRUST_CONTROLLER_ROOTS_V1\n' > "$marker"; chmod 600 "$marker"
    echo 'Agent restart failed; restored the original marker.' >&2; exit 1
  fi
  echo 'Local root restriction restored; Agent token and system service preserved.'
  exit 0
fi
[[ "$controller" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] ||
  { echo 'Provide the exact trusted HTTPS origin used for this Agent pairing.' >&2; exit 2; }
grep -Fq "\"RCM_CONTROLLER_URL\":\"$controller\"" "$starter" ||
  { echo 'Controller origin differs from original pairing; refusing update.' >&2; exit 3; }
node_bin=""
if command -v node >/dev/null 2>&1; then node_bin="$(command -v node)"; fi
if [[ -z "$node_bin" ]]; then
  for candidate in "$root_home"/.local/share/remote-commander/runtime/node-*/bin/node; do
    if [[ -x "$candidate" ]]; then node_bin="$candidate"; break; fi
  done
fi
[[ -n "$node_bin" ]] || { echo 'Node.js missing for root Agent source validation.' >&2; exit 3; }
echo 'This enables controller-authorized file roots outside /root for THIS Linux root Agent.'
echo 'A Web administrator may subsequently change host roots; read/write MCP grants still apply.'
echo 'The Agent will briefly reconnect. It will NOT stop, delete, or recreate Docker containers.'
read -r -p 'Type ENABLE_ROOT_FILE_SYNC to authorize this local security change: ' consent
[[ "$consent" == ENABLE_ROOT_FILE_SYNC ]] || { echo 'Cancelled.'; exit 1; }
tmp="$(mktemp -d "$folder/.rcm-root-sync.XXXXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
curl -fsSL --retry 2 --connect-timeout 15 --max-time 60 "$controller/agent/remote-commander-native.mjs" -o "$tmp/remote-commander-native.mjs"
"$node_bin" --check "$tmp/remote-commander-native.mjs"
grep -Fq 'rootFileSyncEnabled()' "$tmp/remote-commander-native.mjs" ||
  { echo 'Controller does not serve a file-root-sync-capable Agent.' >&2; exit 3; }
chmod 600 "$tmp/remote-commander-native.mjs"
backup="$folder/remote-commander-native.mjs.before-root-sync-$(date +%Y%m%d%H%M%S)-$$"
cp -p -- "$native" "$backup"
had_marker=false
[[ ! -e "$marker" ]] || had_marker=true
if [[ "$had_marker" == false ]]; then
  printf 'RCM_TRUST_CONTROLLER_ROOTS_V1\n' > "$tmp/trust-controller-roots"
  chmod 600 "$tmp/trust-controller-roots"
  mv -- "$tmp/trust-controller-roots" "$marker"
fi
mv -f -- "$tmp/remote-commander-native.mjs" "$native"
if ! systemctl restart "$unit"; then
  cp -p -- "$backup" "$native"
  if [[ "$had_marker" == false ]]; then rm -f -- "$marker"; fi
  systemctl restart "$unit" || :
  echo 'Failed to restart upgraded Agent; restored previous code and local permission policy.' >&2
  exit 1
fi
echo "Root Agent file-root sync enabled: $host"
echo "Previous Agent code backup: $backup"
echo 'No pairing or service reinstall was needed. Authorized file roots are enforced by the controller.'
