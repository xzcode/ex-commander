#!/usr/bin/env bash
# Remote Commander one-command bootstrap; the explicit Linux root-once mode requires sudo.
set -Eeuo pipefail
umask 077
controller="${1:-}"
mode="${2:-}"
if [[ -n "$mode" && "$mode" != "--linux-root-once" ]]; then
  echo 'Unsupported bootstrap mode.' >&2; exit 2
fi
if [[ "$mode" == "--linux-root-once" ]]; then
  [[ "$(uname -s)" == Linux && "$(id -u)" == 0 ]] ||
    { echo 'Linux root 一次接入必须在目标 Linux 使用 sudo 执行。' >&2; exit 2; }
  command -v systemctl >/dev/null 2>&1 ||
    { echo '一次接入需要 Linux systemd。' >&2; exit 2; }
  command -v getent >/dev/null 2>&1 ||
    { echo '无法核验 root 主目录（getent 不可用）。' >&2; exit 2; }
  root_home="$(getent passwd 0 | awk -F: 'NR==1 {print $6}')"
  [[ "$root_home" == /* && -d "$root_home" && ! -L "$root_home" &&
     "$(stat -c %u "$root_home")" == 0 ]] ||
    { echo 'root 主目录缺失、不是 root 所有或为符号链接。' >&2; exit 2; }
  export HOME="$root_home"
  unset XDG_DATA_HOME XDG_CONFIG_HOME
  echo '高级模式：独立配对 root Agent，管理员批准后自动安装 systemd 系统服务。'
fi
if [[ ! "$controller" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] &&
   [[ ! "$controller" =~ ^http://(localhost|127[.]0[.]0[.]1)(:[0-9]{1,5})?$ ]]; then
  printf 'Provide a trusted HTTPS Remote Commander origin.\n' >&2; exit 2
fi
command -v curl >/dev/null 2>&1 || { echo 'curl is required.' >&2; exit 2; }
echo '== Remote Commander · 一条命令接入 =='
echo "控制中心：$controller"
check_node() {
  local exe="$1"
  [[ -x "$exe" ]] || return 1
  "$exe" -e 'const [major,minor]=process.versions.node.split(".").map(Number); process.exit(major>22||(major===22&&minor>=12)?0:1)' >/dev/null 2>&1
}
node_bin=""
if command -v node >/dev/null 2>&1 && check_node "$(command -v node)"; then
  node_bin="$(command -v node)"
  echo "已找到 Node.js $("$node_bin" --version)"
else
  command -v tar >/dev/null 2>&1 || { echo 'tar is required for private Node.js installation.' >&2; exit 2; }
  release="v24.22.3"
  case "$(uname -s)" in
    Darwin) os_target=darwin ;;
    Linux) os_target=linux ;;
    *) echo 'Unsupported OS. Install Node.js 22.12+ manually.' >&2; exit 2 ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) cpu_target=x64 ;;
    arm64|aarch64) cpu_target=arm64 ;;
    *) echo 'Unsupported CPU. Install Node.js 22.12+ manually.' >&2; exit 2 ;;
  esac
  if [[ "$os_target" == linux ]] && command -v ldd >/dev/null 2>&1 &&
    ldd --version 2>&1 | grep -qi musl; then cpu_target="$cpu_target-musl"; fi
  runtime_home="${XDG_DATA_HOME:-$HOME/.local/share}/remote-commander/runtime"
  runtime_dir="$runtime_home/node-$release-$os_target-$cpu_target"
  node_bin="$runtime_dir/bin/node"
  if check_node "$node_bin"; then
    echo "正在复用用户目录的 Node.js $("$node_bin" --version)"
  else
    printf '未发现 Node.js 22.12+。将从 nodejs.org 下载 %s 并安装到当前用户目录。\n' "$release"
    printf '无需 sudo，不会覆盖系统 Node.js。请输入 YES 确认安装：'
    read -r consent
    [[ "$consent" == YES ]] || { echo '用户取消安装。'; exit 1; }
    if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
      echo 'Missing SHA-256 verification utility.' >&2; exit 2
    fi
    temp="$(mktemp -d "${TMPDIR:-/tmp}/rcm-node.XXXXXXXX")"
    trap 'rm -rf -- "$temp"' EXIT
    filename="node-$release-$os_target-$cpu_target.tar.xz"
    base="https://nodejs.org/dist/$release"
    echo "下载官方 Node.js：$filename"
    curl -fsSL --retry 2 --connect-timeout 15 --max-time 120 "$base/SHASUMS256.txt" -o "$temp/SHASUMS256.txt"
    curl -fsSL --retry 2 --connect-timeout 15 --max-time 300 "$base/$filename" -o "$temp/$filename"
    expected="$(awk -v f="$filename" '$2 == f { print $1 }' "$temp/SHASUMS256.txt")"
    [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || { echo 'Official SHA-256 entry missing.' >&2; exit 3; }
    if command -v sha256sum >/dev/null 2>&1; then
      actual="$(sha256sum "$temp/$filename" | awk '{print $1}')"
    else
      actual="$(shasum -a 256 "$temp/$filename" | awk '{print $1}')"
    fi
    [[ "$actual" == "$expected" ]] || { echo 'Node.js SHA-256 verification failed.' >&2; exit 3; }
    mkdir -p "$temp/unpacked" "$runtime_home"
    tar -xf "$temp/$filename" -C "$temp/unpacked" --strip-components=1
    check_node "$temp/unpacked/bin/node" || { echo 'Node.js runtime check failed.' >&2; exit 3; }
    [[ ! -e "$runtime_dir" ]] || { echo 'Private Node runtime exists but is invalid; refusing overwrite.' >&2; exit 3; }
    mv "$temp/unpacked" "$runtime_dir"
    echo "已安装 Node.js $("$node_bin" --version)（仅当前用户）"
  fi
fi
setup_dir="$(mktemp -d "${TMPDIR:-/tmp}/rcm-setup.XXXXXXXX")"
setup="$setup_dir/rcm-quick-pair.mjs"
trap 'rm -rf -- "$setup_dir"; if [[ -n "${temp:-}" ]]; then rm -rf -- "$temp"; fi' EXIT
curl -fsSL --retry 2 --connect-timeout 15 --max-time 60 "$controller/agent/quick-pair.mjs" -o "$setup"
echo '开始设备配对。请按提示确认授权，然后输入后台生成的一次性配对码。'
if [[ -n "$mode" ]]; then
  "$node_bin" "$setup" "$controller" "$mode"
else
  "$node_bin" "$setup" "$controller"
fi
