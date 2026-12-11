#!/usr/bin/env bash
# Remote Commander: opt-in per-user Agent login autostart. Never runs as root.
set -Eeuo pipefail
umask 077
action="${1:-install}"
sudo_mode=false
case "$action" in
  install|status|remove) ;;
  install-sudo) sudo_mode=true; action=install ;;
  *) echo 'Use: autostart.sh install|install-sudo|status|remove [host-id]' >&2; exit 2 ;;
esac
[[ "$(id -u)" -ne 0 ]] || { echo '当前是 root。普通用户 Agent 的登录自启不能使用 sudo/root；若确实需要 root，请先在 root 账号下单独配对，再运行 /agent/autostart-root.sh。' >&2; exit 2; }
base="$HOME/.config/remote-commander-agent"
[[ -d "$base" && ! -L "$base" ]] || { echo '没有找到 Agent 配对目录。请先完成一次配对。' >&2; exit 2; }
host="${2:-}"
if [[ -n "$host" ]]; then
  [[ "$host" =~ ^[A-Za-z0-9_-]{1,80}$ ]] || { echo 'Invalid host ID' >&2; exit 2; }
else
  candidates=()
  for candidate in "$base"/*/start-agent.mjs; do
    [[ -f "$candidate" && ! -L "$candidate" ]] || continue
    candidates+=("$(basename "$(dirname "$candidate")")")
  done
  if [[ "${#candidates[@]}" -eq 0 ]]; then echo '找不到已配对的 Agent。请先配对。' >&2; exit 2; fi
  if [[ "${#candidates[@]}" -eq 1 ]]; then
    host="${candidates[0]}"
  else
    echo '检测到多个已配对设备，请选择：'
    for i in "${!candidates[@]}"; do printf '  %d) %s\n' "$((i+1))" "${candidates[i]}"; done
    read -r -p '输入设备序号：' number
    [[ "$number" =~ ^[0-9]+$ ]] && (( number >= 1 && number <= ${#candidates[@]} )) ||
      { echo '无效设备序号' >&2; exit 2; }
    host="${candidates[number-1]}"
  fi
fi
[[ "$host" =~ ^[A-Za-z0-9_-]{1,80}$ ]] || { echo 'Invalid host ID' >&2; exit 2; }
starter="$base/$host/start-agent.mjs"
[[ -f "$starter" && ! -L "$starter" && ! -L "$base/$host" ]] ||
  { echo '未找到安全的 start-agent.mjs；请先配对。' >&2; exit 2; }

check_node() {
  local exe="$1"
  [[ -x "$exe" ]] || return 1
  "$exe" -e 'const v=process.versions.node.split(".").map(Number);process.exit(v[0]>22||(v[0]===22&&v[1]>=12)?0:1)' >/dev/null 2>&1
}
node_bin=""
if command -v node >/dev/null 2>&1 && check_node "$(command -v node)"; then
  node_bin="$(command -v node)"
else
  for f in "${XDG_DATA_HOME:-$HOME/.local/share}"/remote-commander/runtime/node-*/bin/node; do
    if check_node "$f"; then node_bin="$f"; break; fi
  done
fi
if [[ "$action" == install && -z "$node_bin" ]]; then
  echo '没有找到可用 Node.js 22.12+，请先重新运行后台的一条命令安装。' >&2
  exit 2
fi

safe_write() {
  local target="$1" body="$2" marker="$3" tmp
  if [[ -e "$target" || -L "$target" ]]; then
    [[ -f "$target" && ! -L "$target" ]] && grep -Fq "$marker" "$target" ||
      { printf '拒绝覆盖非本工具管理的启动项：%s\n' "$target" >&2; exit 3; }
  fi
  tmp="$(mktemp "$(dirname "$target")/.rcm-autostart.XXXXXXXX")"
  printf '%s\n' "$body" > "$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$target"
}
ask_install() {
  echo "设备：$host"
  if [[ "$sudo_mode" == true ]]; then
    echo '高级设置：允许本机 agent 用户通过 sudo/suid 程序按系统 sudoers 策略提权。'
    echo '不会创建 sudoers 规则，也不会自动给任何用户设置 root 权限。'
    echo '危险：若管理后台对主机及 MCP 客户端开放 exec，可能被允许使用本机 sudo。'
    read -r -p '请明确输入 ENABLE_AGENT_SUDO：' consent
    [[ "$consent" == ENABLE_AGENT_SUDO ]] || { echo '已取消。'; exit 1; }
  else
    echo '将仅为当前用户设置登录自启动与异常退出自动重启。'
    echo '不会申请管理员权限、修改防火墙或开放入站端口。'
    read -r -p '是否允许安装登录自启动项？输入 YES 确认：' consent
    [[ "$consent" == YES ]] || { echo '已取消。'; exit 1; }
  fi
}
ask_remove() {
  echo "准备取消设备 $host 的登录自启动，不删除配对令牌。"
  read -r -p '输入 YES 确认取消：' consent
  [[ "$consent" == YES ]] || { echo '已取消。'; exit 1; }
}
xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'
}
systemd_quote() {
  local v="$1"
  v="${v//\\/\\\\}"
  v="${v//\"/\\\"}"
  v="${v//%/%%}"
  printf '"%s"' "$v"
}
case "$(uname -s)" in
  Darwin)
    [[ "$sudo_mode" == false ]] || { echo 'install-sudo 仅支持 Linux systemd 用户服务。' >&2; exit 2; }
    label="com.remotecommander.agent.$host"
    file="$HOME/Library/LaunchAgents/$label.plist"
    domain="gui/$(id -u)"
    marker="<!-- Managed by Remote Commander autostart -->"
    case "$action" in
      install)
        ask_install
        [[ -n "$node_bin" ]] || exit 2
        mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/RemoteCommander"
        [[ ! -L "$HOME/Library/LaunchAgents" ]] || { echo 'Refusing symlinked LaunchAgents directory' >&2; exit 3; }
        stdout="$HOME/Library/Logs/RemoteCommander/$host.log"
        stderr="$HOME/Library/Logs/RemoteCommander/$host.err.log"
        body="$(cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
$marker
<key>Label</key><string>$(xml_escape "$label")</string>
<key>ProgramArguments</key><array><string>$(xml_escape "$node_bin")</string><string>$(xml_escape "$starter")</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>$(xml_escape "$stdout")</string>
<key>StandardErrorPath</key><string>$(xml_escape "$stderr")</string>
</dict></plist>
EOF
)"
        safe_write "$file" "$body" "$marker"
        launchctl bootout "$domain/$label" >/dev/null 2>&1 || :
        launchctl bootstrap "$domain" "$file"
        echo "已启用 macOS 登录自启及崩溃自动恢复：$label"
        echo "查看状态：launchctl print $domain/$label"
        ;;
      status)
        echo "设备：$host"
        if [[ -f "$file" && ! -L "$file" ]] && grep -Fq "$marker" "$file"; then
          echo "已配置：$file"
          launchctl print "$domain/$label" 2>&1 | head -n 28 || :
        else echo '未配置登录自启'; fi
        ;;
      remove)
        ask_remove
        if [[ -f "$file" && ! -L "$file" ]] && grep -Fq "$marker" "$file"; then
          launchctl bootout "$domain/$label" >/dev/null 2>&1 || :
          rm -- "$file"
          echo '已取消 LaunchAgent 自启动（并停止受 launchd 管理的实例）。'
        else echo '未发现由本工具创建的启动项'; fi
        ;;
    esac
    ;;
  Linux)
    command -v systemctl >/dev/null 2>&1 || { echo '该 Linux 没有 systemctl，请使用受支持的用户服务管理器。' >&2; exit 2; }
    unit="remote-commander-agent-$host.service"
    folder="$HOME/.config/systemd/user"
    file="$folder/$unit"
    marker="# Managed by Remote Commander autostart"
    case "$action" in
      install)
        ask_install
        [[ -n "$node_bin" ]] || exit 2
        new_privileges_flag=true
        [[ "$sudo_mode" == false ]] || new_privileges_flag=false
        mkdir -p "$folder"
        [[ ! -L "$folder" ]] || { echo 'Refusing symlinked systemd user folder' >&2; exit 3; }
        body="$(cat <<EOF
$marker
[Unit]
Description=Remote Commander Agent ($host)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$(systemd_quote "$node_bin") $(systemd_quote "$starter")
Restart=always
RestartSec=5
NoNewPrivileges=$new_privileges_flag

[Install]
WantedBy=default.target
EOF
)"
        safe_write "$file" "$body" "$marker"
        systemctl --user daemon-reload
        systemctl --user enable "$unit"
        systemctl --user restart "$unit"
        echo "已启用并重启 Linux 用户服务：$unit"
        if [[ "$sudo_mode" == true ]]; then
          echo '当前服务允许 sudo/suid 按系统 sudoers 策略工作；Agent 自身仍作为普通用户运行。'
        else
          echo '当前服务默认 NoNewPrivileges=true，禁止 sudo/suid 提权。'
        fi
        echo '退出后由 systemd 重新拉起；默认随用户登录启动。'
        echo '若需要无用户登录仍开机运行，请由设备管理员另外考虑 loginctl enable-linger。'
        ;;
      status)
        echo "设备：$host"
        if [[ -f "$file" && ! -L "$file" ]] && grep -Fq "$marker" "$file"; then
          systemctl --user is-enabled "$unit" || :
          if grep -Fqx 'NoNewPrivileges=false' "$file"; then
            echo '用户服务的 sudo 兼容模式：已配置（实际权限仍由系统 sudoers 决定）。'
          else
            echo '默认安全模式：NoNewPrivileges=true，阻止 sudo/suid 提权。'
          fi
          systemctl --user status "$unit" --no-pager --lines=12 || :
        else echo '未配置登录自启'; fi
        ;;
      remove)
        ask_remove
        if [[ -f "$file" && ! -L "$file" ]] && grep -Fq "$marker" "$file"; then
          systemctl --user disable --now "$unit" || :
          rm -- "$file"
          systemctl --user daemon-reload
          echo '已取消 systemd 用户服务（并停止其管理的实例）。'
        else echo '未发现由本工具创建的启动项'; fi
        ;;
    esac
    ;;
  *)
    echo '仅支持 macOS 或使用 systemd user 的 Linux；Windows 请使用 PowerShell 版。' >&2
    exit 2
    ;;
esac
