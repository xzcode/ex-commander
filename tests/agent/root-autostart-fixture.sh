#!/usr/bin/env bash
# Run only inside a disposable, network-disconnected root container.
set -Eeuo pipefail
[[ "${RCM_ROOT_FIXTURE:-}" == 1 && "$(id -u)" == 0 ]] ||
  { echo 'Refusing to test system services outside the disposable root fixture' >&2; exit 2; }
root_script=/tmp/rcm-root.sh
[[ -f "$root_script" ]] || exit 2
mkdir -p /etc/systemd/system /tmp/rcm-bin /root/.config/remote-commander-agent/fixture-root
cat > /tmp/rcm-bin/systemctl <<'FAKE'
#!/bin/sh
printf '%s\n' "$*" >> /tmp/rcm-systemctl-calls
exit 0
FAKE
chmod 755 /tmp/rcm-bin/systemctl
export PATH="/tmp/rcm-bin:$PATH"
folder=/root/.config/remote-commander-agent/fixture-root
chmod 700 /root/.config/remote-commander-agent "$folder"
printf '// fixture root Agent startup; never executed\n' > "$folder/start-agent.mjs"
printf 'fixture-credential-not-for-real-use\n' > "$folder/agent-token"
chmod 600 "$folder/start-agent.mjs" "$folder/agent-token"

# A root Agent must not be installed without an exact opt-in phrase.
if printf 'YES\n' | bash "$root_script" install fixture-root >/dev/null 2>&1; then
  echo 'Root install unexpectedly accepted ordinary YES' >&2; exit 1
fi
unit=/etc/systemd/system/remote-commander-agent-root-fixture-root.service
[[ ! -e "$unit" ]] || { echo 'Unconfirmed unit was written' >&2; exit 1; }

# Root-owned and private pairing, explicitly confirmed.
printf 'ENABLE_ROOT_AGENT\n' | bash "$root_script" install fixture-root
grep -Fxq 'User=root' "$unit"
# The WorkingDirectory= directive must be a raw absolute path, not an ExecStart= quoted argument.
# Quoted paths fail with systemd's "Unit has a bad unit file setting" on Ubuntu.
grep -Fxq 'WorkingDirectory=/root' "$unit"
if grep -Fq 'WorkingDirectory="' "$unit"; then
  echo 'Invalid quoted WorkingDirectory generated' >&2; exit 1
fi
if command -v systemd-analyze >/dev/null 2>&1; then
  systemd-analyze verify "$unit"
fi
grep -Fxq 'NoNewPrivileges=true' "$unit"
grep -Fq 'Restart=always' "$unit"
grep -Fq '/root/.config/remote-commander-agent/fixture-root/start-agent.mjs' "$unit"
grep -Fq 'enable remote-commander-agent-root-fixture-root.service' /tmp/rcm-systemctl-calls
bash "$root_script" status fixture-root

# Removing the user credential must not prevent explicit removal of the service.
rm -f "$folder/agent-token" "$folder/start-agent.mjs"
printf 'REMOVE_ROOT_AGENT\n' | bash "$root_script" remove fixture-root
[[ ! -e "$unit" ]] || { echo 'Unit remains after remove' >&2; exit 1; }
grep -Fq 'disable --now remote-commander-agent-root-fixture-root.service' /tmp/rcm-systemctl-calls
printf 'Root service fixture passed (no real systemd actions, no network).\n'
