#!/usr/bin/env bash
# All Docker operations are mocked; no host services are touched.
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd -P)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin"
export MOCK_LOG="$tmp/docker.log"
: > "$MOCK_LOG"
cat > "$tmp/bin/docker" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
configured=$(awk -F= '$1=="RCM_IMAGE"{print $2}' .env 2>/dev/null || true)
printf 'configured=%s override=%s | %s\n' "$configured" "${RCM_IMAGE:-}" "$*" >> "$MOCK_LOG"
case "$*" in
  'compose ps --all --quiet')
    if [[ "${MOCK_FOREIGN_PROJECT:-0}" == 1 ]]; then echo foreign; fi ;;
  'inspect --format '*) echo /other/deployment ;;
  'compose ps --status running -q server') echo mock-server ;;
  'compose run --rm --no-deps server node apps/server/dist/cli.js backup '*)
    for arg in "$@"; do
      if [[ "$arg" == /backups/*.rcmb ]]; then printf 'mock encrypted snapshot' > ".${arg}"; fi
    done ;;
  'compose up -d --no-build --wait '*)
    if [[ "${MOCK_FAIL_UP:-0}" == 1 ]]; then exit 9; fi ;;
esac
exit 0
MOCK
chmod +x "$tmp/bin/docker"
export PATH="$tmp/bin:$PATH"
unset COMPOSE_FILE COMPOSE_PROJECT_NAME RCM_IMAGE
fixture() {
  local target="$tmp/$1"
  mkdir -p "$target/scripts"
  cp "$repo"/scripts/{init,install,deploy,deployment-common,backup,restore,doctor,upgrade}.sh "$target/scripts/"
  touch "$target"/{Dockerfile,package-lock.json,compose.yaml,compose.image.yaml,compose.tls.yaml}
  cd "$target"
}
reject() {
  if "$@" > "$tmp/rejected.log" 2>&1; then echo 'Expected operation to fail' >&2; exit 1; fi
}
ref=ghcr.io/xzcode/ex-commander:0.1.0
next=ghcr.io/xzcode/ex-commander:0.2.0
third=ghcr.io/xzcode/ex-commander:0.3.0
fixture invalid
reject bash scripts/install.sh --image ghcr.io/xzcode/ex-commander:latest --configure-only
reject bash scripts/install.sh --port 65536 --configure-only
reject bash scripts/install.sh --proxy-origin 'https://mcp.example.com/path' --configure-only
reject bash scripts/install.sh --tls-domain mcp.example.com --proxy-origin https://proxy.example.com --configure-only
[[ ! -e .env && ! -d secrets ]]
fixture source
bash scripts/install.sh --source --configure-only --port 3111 --project ex-commander-fixture
grep -Fx 'COMPOSE_PROJECT_NAME=ex-commander-fixture' .env
grep -Fx 'COMPOSE_FILE=compose.yaml' .env
grep -Fx 'PUBLIC_URL=http://localhost:3111' .env
cp secrets/master_key "$tmp/master"
cp .env "$tmp/source.env"
reject bash scripts/install.sh --configure-only
cmp secrets/master_key "$tmp/master"
cmp .env "$tmp/source.env"
[[ ! -s "$MOCK_LOG" ]]
bash scripts/deploy.sh
grep -F 'compose up -d --build --wait --wait-timeout 180' "$MOCK_LOG"
export MOCK_FOREIGN_PROJECT=1
reject bash scripts/deploy.sh
unset MOCK_FOREIGN_PROJECT
fixture image
bash scripts/install.sh --image "$ref" --tls-domain mcp.example.com --project ex-commander-image-fixture --configure-only
grep -Fx 'COMPOSE_FILE=compose.yaml:compose.image.yaml:compose.tls.yaml' .env
grep -Fx 'PUBLIC_URL=https://mcp.example.com' .env
grep -Fx "RCM_IMAGE=$ref" .env
bash scripts/deploy.sh --image --tls
grep -F 'compose pull server' "$MOCK_LOG"
grep -F 'compose up -d --no-build --wait --wait-timeout 180' "$MOCK_LOG"
reject env COMPOSE_PROJECT_NAME=wrong bash scripts/deploy.sh
: > "$MOCK_LOG"
bash scripts/upgrade.sh --image "$next"
grep -Fx "RCM_IMAGE=$next" .env
grep -Fx "RCM_IMAGE=$ref" .env.previous
grep -F "configured=$ref override=$next | compose pull server" "$MOCK_LOG"
grep -F "configured=$ref override= | compose run --rm --no-deps server node apps/server/dist/cli.js backup" "$MOCK_LOG"
grep -F "configured=$next override= | compose up -d --no-build --wait" "$MOCK_LOG"
[[ $(find backups -maxdepth 1 -name '*.rcmb' | wc -l) -eq 1 ]]
export MOCK_FAIL_UP=1
reject bash scripts/upgrade.sh --image "$third"
unset MOCK_FAIL_UP
grep -Fx "RCM_IMAGE=$third" .env
grep -Fx "RCM_IMAGE=$next" .env.previous
grep -F "configured=$third override= | compose stop server" "$MOCK_LOG"
[[ $(find backups -maxdepth 1 -name '*.rcmb' | wc -l) -eq 2 ]]
fixture proxy
bash scripts/install.sh --proxy-origin https://mcp.example.com:8443 --configure-only
grep -Fx 'PUBLIC_URL=https://mcp.example.com:8443' .env
grep -Fx 'REVERSE_PROXY=true' .env
grep -Fx 'COMPOSE_FILE=compose.yaml' .env
printf '%s\n' 'Deployment configuration, preservation, collision, upgrade and failure fixtures passed.'
