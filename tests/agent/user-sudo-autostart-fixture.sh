#!/usr/bin/env bash
# Only touches a disposable HOME with a fake systemctl; never a real user service.
set -Eeuo pipefail
[[ "$(id -u)" -ne 0 ]] || { echo 'Run fixture as an ordinary CI user'; exit 2; }
original_path="$PATH"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/rcm-user-sudo.XXXXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
export HOME="$tmp/home"
mkdir -p "$HOME/.config/remote-commander-agent/fixture" "$tmp/bin"
printf '// fixture starter never launched\n' > "$HOME/.config/remote-commander-agent/fixture/start-agent.mjs"
export RCM_SYSTEMCTL_FIXTURE_LOG="$tmp/systemctl.calls"
cat > "$tmp/bin/systemctl" <<'FAKE'
#!/bin/sh
printf '%s\n' "$*" >> "$RCM_SYSTEMCTL_FIXTURE_LOG"
exit 0
FAKE
chmod 700 "$tmp/bin/systemctl"
export PATH="$tmp/bin:$original_path"
installer="$(pwd)/apps/web/public/agent/autostart.sh"
unit="$HOME/.config/systemd/user/remote-commander-agent-fixture.service"

printf 'YES\n' | bash "$installer" install fixture
grep -Fxq 'NoNewPrivileges=true' "$unit"
if printf 'YES\n' | bash "$installer" install-sudo fixture >/dev/null 2>&1; then
  echo 'install-sudo incorrectly accepted ordinary YES' >&2; exit 1
fi
grep -Fxq 'NoNewPrivileges=true' "$unit"

printf 'ENABLE_AGENT_SUDO\n' | bash "$installer" install-sudo fixture
grep -Fxq 'NoNewPrivileges=false' "$unit"
grep -Fq 'restart remote-commander-agent-fixture.service' "$RCM_SYSTEMCTL_FIXTURE_LOG"

printf 'YES\n' | bash "$installer" install fixture
grep -Fxq 'NoNewPrivileges=true' "$unit"
echo 'User Agent systemd sudo opt-in fixture passed (fake systemctl, disposable HOME).'
