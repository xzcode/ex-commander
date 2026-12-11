#!/usr/bin/env bash
# Explicit Linux root Agent systemd service. Never silently elevate a user Agent.
set -Eeuo pipefail
umask 077

action="${1:-}"
case "$action" in
  install|status|remove) ;;
  *) printf '用法: autostart-root.sh install|status|remove [host-id]\n' >&2; exit 2 ;;
esac
[[ "$(uname -s)" == "Linux" && "$(id -u)" == "0" ]] ||
  { echo '仅支持 Linux root；请在授权的目标服务器上明确以 root 身份执行。' >&2; exit 2; }
command -v systemctl >/dev/null 2>&1 ||
  { echo '服务器缺少 systemd systemctl，不支持 root 系统服务。' >&2; exit 2; }
command -v getent >/dev/null 2>&1 ||
  { echo '服务器缺少 getent，无法核实 root 主目录。' >&2; exit 2; }

# sudo -E must not make root manage another user's credentials.
root_home="$(getent passwd 0 | awk -F: 'NR==1 {print $6}')"
[[ "$root_home" == /* && "$root_home" != *$'\r'* && "$root_home" != *$'\n'* &&
   -d "$root_home" && ! -L "$root_home" && "$(stat -c %u "$root_home")" == "0" ]] ||
  { echo 'root 主目录不存在或不可信。' >&2; exit 3; }
base="$root_home/.config/remote-commander-agent"
if [[ "$action" == install || -z "${2:-}" ]]; then
  [[ -d "$base" && ! -L "$base" ]] ||
    { echo '没有找到 root 独立配对的 Agent。不能用 sudo 接管普通用户的配对；首次安装请先在 root 账户下完成新配对。状态/移除操作可指定 host-id。' >&2; exit 3; }
fi

host="${2:-}"
if [[ -n "$host" ]]; then
  [[ "$host" =~ ^[A-Za-z0-9_-]{1,80}$ ]] || { echo 'Invalid host ID' >&2; exit 2; }
else
  candidates=()
  for candidate in "$base"/*/start-agent.mjs; do
    [[ -f "$candidate" && ! -L "$candidate" && ! -L "$(dirname "$candidate")" ]] || continue
    candidates+=("$(basename "$(dirname "$candidate")")")
  done
  if (( ${#candidates[@]} == 0 )); then echo '找不到 root 配对。请先用 root 账户配对。' >&2; exit 3; fi
  if (( ${#candidates[@]} == 1 )); then host="${candidates[0]}"
  else
    echo '检测到多个 root 配对，选择要注册为系统服务的 Agent：'
    for i in "${!candidates[@]}"; do printf '  %d) %s\n' "$((i+1))" "${candidates[i]}"; done
    read -r -p '选择序号：' n
    [[ "$n" =~ ^[0-9]+$ ]] && (( n >= 1 && n <= ${#candidates[@]} )) ||
      { echo '无效序号。' >&2; exit 2; }
    host="${candidates[n-1]}"
  fi
fi
[[ "$host" =~ ^[A-Za-z0-9_-]{1,80}$ ]] || { echo 'Invalid host ID' >&2; exit 2; }

folder="$base/$host"
starter="$folder/start-agent.mjs"
token="$folder/agent-token"
if [[ "$action" == install ]]; then
  for f in "$base" "$folder" "$starter" "$token"; do
  [[ -e "$f" && ! -L "$f" && "$(stat -c %u "$f")" == 0 ]] ||
    { echo "root 配对文件必须由 root 持有，且不得是符号链接：$f" >&2; exit 3; }
  mode="$(stat -c %a "$f")"
  [[ "$mode" =~ ^[0-7]{3,4}$ ]] && (( (8#$mode & 077) == 0 )) ||
    { echo "root 配对文件权限过宽：$f" >&2; exit 3; }
done
[[ -f "$starter" && -f "$token" && -d "$folder" ]] ||
  { echo 'root 配对文件类型无效。' >&2; exit 3; }
fi

unit="remote-commander-agent-root-$host.service"
unit_dir="/etc/systemd/system"
file="$unit_dir/$unit"
marker="# Managed by Remote Commander root autostart"
[[ -d "$unit_dir" && ! -L "$unit_dir" && "$(stat -c %u "$unit_dir")" == "0" ]] ||
  { echo 'systemd 服务目录不存在或不可信。' >&2; exit 3; }
if [[ -e "$file" || -L "$file" ]]; then
  [[ -f "$file" && ! -L "$file" && "$(stat -c %u "$file")" == 0 ]] &&
    grep -Fxq "$marker" "$file" ||
    { echo "拒绝修改非本工具创建的服务：$file" >&2; exit 3; }
fi

check_node() {
  local exe="$1"
  [[ -x "$exe" ]] || return 1
  "$exe" -e 'const [ma,mi]=process.versions.node.split(".").map(Number);process.exit(ma>22||(ma===22&&mi>=12)?0:1)' >/dev/null 2>&1
}
systemd_quote() {
  local s="$1"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="${s//%/%%}"
  printf '"%s"' "$s"
}

# WorkingDirectory= is parsed as a single path, not as an ExecStart= command line.
# Quoting it with double quotes makes systemd treat the quote as part of the path
# (e.g. WorkingDirectory="/root"), causing a fatal "bad unit file setting".
# Only escape systemd's backslash/percent metacharacters; do not add shell quotes.
systemd_directory_value() {
  local s="$1"
  s="${s//\\/\\\\}"; s="${s//%/%%}"
  printf '%s' "$s"
}

case "$action" in
  install)
    node_bin=""
    if command -v node >/dev/null 2>&1 && check_node "$(command -v node)"; then
      node_bin="$(command -v node)"
    else
      for candidate in "$root_home"/.local/share/remote-commander/runtime/node-*/bin/node; do
        if check_node "$candidate"; then node_bin="$candidate"; break; fi
      done
    fi
    [[ -n "$node_bin" ]] ||
      { echo 'root 账户没有 Node.js 22.12+。请先以 root 完成配对/用户目录 Node 安装。' >&2; exit 3; }
    echo "目标服务器 root Agent：$host"
    echo '高风险：将安装随系统开机运行的 root Agent。'
    echo '任何拥有此主机 exec 授权的 MCP 客户端都可能执行具有完整 root 权限的命令。'
    echo '服务器必须由你所有或经明确授权。不会安装 SSH、修改防火墙或开放入站端口。'
    read -r -p '确认启用常驻 root Agent，请完整输入 ENABLE_ROOT_AGENT：' consent
    [[ "$consent" == ENABLE_ROOT_AGENT ]] || { echo '已取消 root 启动项。'; exit 1; }
    body="$(cat <<EOF
$marker
[Unit]
Description=Remote Commander explicitly privileged root Agent ($host)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
Group=root
WorkingDirectory=$(systemd_directory_value "$root_home")
ExecStart=$(systemd_quote "$node_bin") $(systemd_quote "$starter")
UMask=0077
NoNewPrivileges=true
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
)"
    tmp="$(mktemp "$unit_dir/.rcm-root.XXXXXXXX")"
    trap 'rm -f -- "$tmp"' EXIT
    printf '%s\n' "$body" > "$tmp"
    chmod 600 "$tmp"
    mv -f -- "$tmp" "$file"
    trap - EXIT
    systemctl daemon-reload
    systemctl enable "$unit"
    systemctl restart "$unit"
    echo "已安装 root 系统服务：$unit"
    echo '查看服务状态：bash rcm-autostart-root.sh status'
    ;;
  status)
    echo "设备：$host（root 系统服务）"
    if [[ -f "$file" ]]; then
      systemctl is-enabled "$unit" || :
      systemctl status "$unit" --no-pager --lines=12 || :
    else echo '尚未安装 root 系统服务'; fi
    ;;
  remove)
    echo "准备停止并移除 root Agent 系统服务：$unit（不会删除 Agent 凭据）"
    read -r -p '确认取消，请完整输入 REMOVE_ROOT_AGENT：' consent
    [[ "$consent" == REMOVE_ROOT_AGENT ]] || { echo '已取消。'; exit 1; }
    if [[ -f "$file" ]]; then
      systemctl disable --now "$unit"
      rm -- "$file"
      systemctl daemon-reload
      echo 'root 系统服务已移除。后台的 Agent 凭据仍需按需撤销。'
    else echo '未发现由本工具管理的 root 系统服务'; fi
    ;;
esac
