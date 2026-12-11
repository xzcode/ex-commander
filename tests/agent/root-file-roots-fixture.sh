#!/usr/bin/env bash
# Runs in an isolated network-disabled disposable root container only.
set -Eeuo pipefail
[[ "${RCM_ROOT_FIXTURE:-}" == 1 && "$(id -u)" == 0 ]] ||
  { echo 'Refuse privileged fixture outside isolated container' >&2; exit 2; }
script=/tmp/rcm-root-file-roots.sh
host=fixture-root-sync
folder="/root/.config/remote-commander-agent/$host"
unit="remote-commander-agent-root-$host.service"
mkdir -p "$folder" /tmp/rcm-test-bin /etc/systemd/system
chmod 700 /root/.config/remote-commander-agent "$folder"
cat > "$folder/start-agent.mjs" <<'SRC'
const env={...process.env,...{"RCM_CONTROLLER_URL":"https://controller.example","RCM_HOST_ID":"fixture-root-sync","RCM_AGENT_TOKEN_FILE":"/root/.config/remote-commander-agent/fixture-root-sync/agent-token","RCM_ALLOWED_ROOT":"/root"}};
SRC
printf '%s\n' 'fixture-only-no-usable-credential' > "$folder/agent-token"
printf '%s\n' '// original test-only Agent' > "$folder/remote-commander-native.mjs"
chmod 600 "$folder"/*.mjs "$folder/agent-token"
cat > "/etc/systemd/system/$unit" <<UNIT
# Managed by Remote Commander root autostart
[Service]
User=root
ExecStart=/bin/true
UNIT
cat > /tmp/agent-root-sync-current.mjs <<'SRC'
#!/usr/bin/env node
function rootFileSyncEnabled() { return true; }
// Valid isolated fixture source, never connects externally.
SRC
cat > /tmp/rcm-test-bin/curl <<'CURL'
#!/usr/bin/env bash
set -eu
output=""
while (( $# )); do
  if [[ "$1" == "-o" ]]; then shift; output="$1"; fi
  shift
done
[[ "$output" == /root/.config/remote-commander-agent/fixture-root-sync/.rcm-root-sync.* ]] || exit 9
cp /tmp/agent-root-sync-current.mjs "$output"
CURL
cat > /tmp/rcm-test-bin/systemctl <<'SYSTEMD'
#!/usr/bin/env bash
printf '%s\n' "$*" >> /tmp/rcm-root-sync-systemctl-calls
exit 0
SYSTEMD
chmod 755 /tmp/rcm-test-bin/curl /tmp/rcm-test-bin/systemctl
export PATH="/tmp/rcm-test-bin:$PATH"

bash "$script" status "$host"
[[ ! -e "$folder/trust-controller-roots" ]]
# Refuse an incomplete confirmation and preserve the unmodified Agent.
if printf 'YES\n' | bash "$script" enable "$host" https://controller.example >/dev/null 2>&1; then
  echo 'Unsafe confirmation accepted' >&2; exit 1
fi
[[ ! -e "$folder/trust-controller-roots" ]]
if printf 'ENABLE_ROOT_FILE_SYNC\n' | bash "$script" enable "$host" https://other.example >/dev/null 2>&1; then
  echo 'Wrong controller origin accepted' >&2; exit 1
fi
printf 'ENABLE_ROOT_FILE_SYNC\n' | bash "$script" enable "$host" https://controller.example
grep -Fxq 'RCM_TRUST_CONTROLLER_ROOTS_V1' "$folder/trust-controller-roots"
[[ "$(stat -c %a "$folder/trust-controller-roots")" == 600 ]]
grep -Fq 'rootFileSyncEnabled()' "$folder/remote-commander-native.mjs"
grep -Fq "restart $unit" /tmp/rcm-root-sync-systemctl-calls
printf 'DISABLE_ROOT_FILE_SYNC\n' | bash "$script" disable "$host"
[[ ! -e "$folder/trust-controller-roots" ]]
[[ -f "$folder/agent-token" ]]
echo 'Root file-root opt-in and rollback passed; no real systemd/network/Docker changes.'
