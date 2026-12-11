#!/usr/bin/env bash
# Remote Commander Native Agent in-place upgrade for a previously paired Unix user.
# Does not create a new pairing, change tokens, grant sudo, or install a service.
set -Eeuo pipefail
umask 077
controller="${1:-}"
host="${2:-}"
if [[ ! "$controller" =~ ^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]] &&
   [[ ! "$controller" =~ ^http://(localhost|127[.]0[.]0[.]1)(:[0-9]{1,5})?$ ]]; then
  echo '请提供可信任的 HTTPS 控制中心 origin（不得有路径或查询参数）。' >&2
  exit 2
fi
case "$(uname -s)" in
  Linux|Darwin) ;;
  *) echo 'PTY 升级脚本只支持 Linux/macOS；Windows 保留原来的非 PTY 模式。' >&2; exit 2 ;;
esac
[[ "$(id -u)" -ne 0 ]] ||
  { echo '普通用户 Agent 升级不能使用 sudo/root，请切换到原来配对的用户。' >&2; exit 2; }
command -v curl >/dev/null 2>&1 || { echo '找不到 curl。' >&2; exit 2; }
base="$HOME/.config/remote-commander-agent"
[[ -d "$base" && -O "$base" && ! -L "$base" ]] ||
  { echo '当前用户没有已配对的 Agent。请在原配对账户下执行。' >&2; exit 2; }
if [[ -z "$host" ]]; then
  candidates=()
  for folder in "$base"/*; do
    [[ -d "$folder" && ! -L "$folder" && -f "$folder/start-agent.mjs" ]] || continue
    candidates+=("$(basename "$folder")")
  done
  case "${#candidates[@]}" in
    0) echo '没有找到已配对的 Agent。' >&2; exit 2 ;;
    1) host="${candidates[0]}" ;;
    *)
      echo '当前账号有多个 Agent，请选择要升级的设备：'
      for i in "${!candidates[@]}"; do
        printf '  %d) %s\n' "$((i + 1))" "${candidates[i]}"
      done
      read -r -p '输入序号：' index
      [[ "$index" =~ ^[0-9]+$ ]] && (( index >= 1 && index <= ${#candidates[@]} )) ||
        { echo '无效序号。' >&2; exit 2; }
      host="${candidates[index-1]}"
      ;;
  esac
fi
[[ "$host" =~ ^[A-Za-z0-9_-]{1,80}$ ]] || { echo '无效 Agent ID。' >&2; exit 2; }
folder="$base/$host"
starter="$folder/start-agent.mjs"
native="$folder/remote-commander-native.mjs"
token="$folder/agent-token"
for target in "$folder" "$starter" "$native" "$token"; do
  [[ -e "$target" && ! -L "$target" && -O "$target" ]] ||
    { echo "不可信或不属于当前用户的配对文件：$target" >&2; exit 3; }
done
[[ -d "$folder" && -f "$starter" && -f "$native" && -f "$token" ]] ||
  { echo 'Agent 配对目录结构不正确。' >&2; exit 3; }
grep -Fq "\"RCM_CONTROLLER_URL\":\"$controller\"" "$starter" ||
  { echo '控制中心 URL 与当前 Agent 配对记录不一致。请使用当时配对的 HTTPS origin。' >&2; exit 3; }
node_bin=""
if command -v node >/dev/null 2>&1; then node_bin="$(command -v node)"; fi
if [[ -z "$node_bin" ]]; then
  for candidate in "${XDG_DATA_HOME:-$HOME/.local/share}"/remote-commander/runtime/node-*/bin/node; do
    if [[ -x "$candidate" ]]; then node_bin="$candidate"; break; fi
  done
fi
[[ -n "$node_bin" ]] || { echo '未找到原 Agent 的 Node.js 运行环境。' >&2; exit 2; }
if ! command -v python3 >/dev/null 2>&1 ||
   ! python3 -c 'import pty, fcntl, termios, selectors' >/dev/null 2>&1; then
  echo 'PTY 终端需要 Python 3（仅标准库）。请先为此用户安装 Python 3，再升级。' >&2
  exit 2
fi
echo "控制中心：$controller"
echo "设备：$host"
echo "升级内容：Native Agent + PTY 组件。会保留现有配对 Token 和运行账号。"
echo '终端会支持交互式 sudo 密码提示，但不会自动授予 sudo 或 root 权限。'
read -r -p '确认更新当前 Agent？输入 UPGRADE_AGENT：' consent
[[ "$consent" == UPGRADE_AGENT ]] || { echo '用户取消。'; exit 1; }

tmp="$(mktemp -d "$folder/.rcm-pty-upgrade.XXXXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
curl -fsSL --retry 2 --connect-timeout 15 --max-time 60 "$controller/agent/remote-commander-native.mjs" -o "$tmp/remote-commander-native.mjs"
curl -fsSL --retry 2 --connect-timeout 15 --max-time 60 "$controller/agent/native-pty.py" -o "$tmp/native-pty.py"
"$node_bin" --check "$tmp/remote-commander-native.mjs"
python3 -c 'import ast,sys;ast.parse(open(sys.argv[1],encoding="utf-8").read())' "$tmp/native-pty.py"
chmod 600 "$tmp/remote-commander-native.mjs" "$tmp/native-pty.py"
backup="$folder/remote-commander-native.mjs.before-pty-$(date +%Y%m%d%H%M%S)-$$"
cp -p -- "$native" "$backup"
# Rename each separately, after both downloads and syntax checks succeed.
mv -f -- "$tmp/native-pty.py" "$folder/native-pty.py"
mv -f -- "$tmp/remote-commander-native.mjs" "$native"
echo "升级已写入：$folder"
echo "旧版 Agent 备份：$backup"
case "$(uname -s)" in
  Linux)
    unit="remote-commander-agent-$host.service"
    file="$HOME/.config/systemd/user/$unit"
    if [[ -f "$file" && ! -L "$file" ]] && grep -Fq '# Managed by Remote Commander autostart' "$file"; then
      if systemctl --user is-active --quiet "$unit"; then
        systemctl --user restart "$unit"
        echo "已重启当前用户的 systemd Agent 服务：$unit"
        if grep -Fqx 'NoNewPrivileges=true' "$file"; then
          echo '提示：当前用户服务禁止 sudo/suid 提权。若你确实需要交互式 sudo，'
          echo '请明确执行：curl -fsSLo rcm-autostart.sh '"$controller"'/agent/autostart.sh'
          echo '然后（同一普通用户）：bash rcm-autostart.sh install-sudo'
          echo '这会要求输入 ENABLE_AGENT_SUDO，并依然由系统 sudoers 决定实际权限。'
        fi
      else
        echo "服务尚未运行：可在当前账号下执行 systemctl --user start '$unit'"
      fi
    else
      echo "没有找到受管理的用户级 systemd 服务；如 Agent 由终端启动，请先结束旧进程，再运行："
      echo "\"$node_bin\" \"$starter\""
    fi
    ;;
  Darwin)
    label="com.remotecommander.agent.$host"
    file="$HOME/Library/LaunchAgents/$label.plist"
    if [[ -f "$file" && ! -L "$file" ]] && grep -Fq '<!-- Managed by Remote Commander autostart -->' "$file"; then
      launchctl kickstart -k "gui/$(id -u)/$label"
      echo "已要求 launchd 重启 Agent：$label"
    else
      echo "没有找到本工具管理的 LaunchAgent；如之前在终端运行，请重启："
      echo "\"$node_bin\" \"$starter\""
    fi
    ;;
esac
echo '注意：PTY 需要后台为该主机启用 allowExec，用户原有 sudoers 策略不变。'
