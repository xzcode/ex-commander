# Remote Commander Agent：登录自启动与断线重连

**现有 Agent 已内置 WebSocket 自动重连**，服务器恢复或网络重新可用后会尝试重新上线。若要在电脑重启、用户重新登录或者 Agent 意外退出后仍恢复连接，需要操作系统管理登录启动项。

## 在配对后台直接复制

打开 [EX Commander 后台](https://mcp.example.com/) → 「主机管理」→「快速配对新设备」。

现在**不用先生成新的邀请码**，就能在弹窗下方找到「配对完成后 · 登录自启与掉线恢复」：选择 macOS/Linux/Windows，分别复制“设置登录自启 / 查看状态 / 取消登录自启”的完整命令。在独立的邀请页面 `/pair/` 也显示相同的命令。

这些命令仅用于**设备已经完成配对之后**的操作；必须在**被管理的目标电脑本机**运行，不能在控制器服务器上执行来代替目标电脑。多个已配对 Agent 时，脚本会列出本机配置供用户选择。不会将长期 Token 嵌入命令行。

## macOS

目标电脑在用户已登录的终端运行：

```bash
curl -fsSLo rcm-autostart.sh https://mcp.example.com/agent/autostart.sh && bash rcm-autostart.sh install
```

命令检测本机配对文件、Node.js 运行时，征求设备所有者输入 **YES** 后安装一个当前用户的 `~/Library/LaunchAgents/com.remotecommander.agent.<host-id>.plist`。使用 `RunAtLoad` / `KeepAlive`，登录时启动，异常退出后由 `launchd` 重新启动。

查看状态：

```bash
bash rcm-autostart.sh status
```

取消自启（停止受 launchd 管理的进程，不删除配对令牌）：

```bash
bash rcm-autostart.sh remove
```

该服务属于当前用户的 LaunchAgent，**需要图形用户会话**；不是未登录即可运行的系统守护进程。

## Linux（systemd 用户服务）

```bash
curl -fsSLo rcm-autostart.sh https://mcp.example.com/agent/autostart.sh && bash rcm-autostart.sh install
```

用户输入 YES 后安装 `~/.config/systemd/user/remote-commander-agent-<host-id>.service`，并通过 `systemctl --user enable --now` 启动，`Restart=always`，失败后约 5 秒自动恢复。可用 `bash rcm-autostart.sh status` 查看或 `bash rcm-autostart.sh remove` 取消。

如果需要**用户没有登录仍保持运行**，需要额外配置用户 lingering：

```bash
loginctl enable-linger "$(whoami)"
```

此操作可能需要系统管理员授权；脚本**不会自动执行**。非 systemd 或没有用户会话总线的环境需要另选受支持的用户服务管理器。

## Windows PowerShell

使用当前用户的 PowerShell 运行：

```powershell
& ([scriptblock]::Create((irm -ErrorAction Stop 'https://mcp.example.com/agent/autostart.ps1'))) -Action install
```

脚本要求输入 YES 后，创建当前用户的 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 登录启动项 `RemoteCommanderAgent-<host-id>`。登录后由 **Node.js 监护进程**启动原生 Agent；如果 Agent 子进程意外退出，将约 5 秒后重新启动。主进程仍可能显示一个命令行窗口，**不会静默隐藏或使用管理员权限**。

查看状态：

```powershell
& ([scriptblock]::Create((irm -ErrorAction Stop 'https://mcp.example.com/agent/autostart.ps1'))) -Action status
```

取消自启：

```powershell
& ([scriptblock]::Create((irm -ErrorAction Stop 'https://mcp.example.com/agent/autostart.ps1'))) -Action remove
```

取消注册只影响**下次登录**，不会强制停止当前已经启动的 Agent；需要在本机关闭进程或退出用户会话。Windows 实机的注册表权限和登录行为尚需实机验收。

## 安全与边界

- 登录自启动不是后台远程安装：命令需要**设备所有者自行在本机执行**、明确输入 YES，绝不远程静默配置。
- 只对已经存在于当前用户配置目录 `~/.config/remote-commander-agent/` 的 Agent 生效，不接管其他设备、其他用户的启动项，不需要 `sudo` 或管理员权限。
- 取消登录启动项不等于撤销远程授权。要彻底失效，请在后台「主机管理」撤销对应 Agent 凭据，并在本机删除其 Token、停止运行进程。
- **电脑关机或休眠时无法远程连接**。macOS LaunchAgent、Windows 登录启动项默认都要等用户登录；Linux 需要显式开启 lingering 才能不登录运行。
- 目标电脑仍需能访问控制器 HTTPS/WSS 的 `443/TCP`。原生 Agent 不需要 SSH、公网 IP 或目标入站端口。
- 安装脚本是公开可审查的，设备所有者可在运行前先检查源码。macOS/Windows 的登录服务兼容性尚未经过真实机器验收。

## Linux root 开机自启（显式高权限，可选）

在自己的专用服务器上，确实可能需要 root 权限。**普通用户 Agent 可以在其 Shell 中按需运行具备权限的 `sudo` 命令**，这和让 Agent 本身始终以 root 运行是两回事。普通用户方案更适合日常开发；root Agent 仅适合明确需要持续维护系统服务的可信环境。

旧的 `/agent/autostart.sh` 仍**默认拒绝 root**，以免 `sudo` 意外把普通用户的配对密钥放进 root 账户。现在另有**独立** `/agent/autostart-root.sh`，仅在目标 Linux 机器上以 root 运行，并注册独立的 systemd **系统服务**（非 `systemd --user`）。只有拥有单独 root 配对凭据的主机能启用，启动时随系统开机运行，不需要 root 登录桌面或启用 linger。

操作过程：

1. 在目标服务器的可信本地终端中进入 root 登录会话（可用 `sudo -i`，但不要用 `sudo` 直接运行放在普通用户可写目录的任意脚本）。打开后台「主机管理 → 快速配对新设备」，在 root 登录会话下运行后台提供的 Linux 一键配对命令。配对程序识别到 Linux root 后，需要依次输入 **`PAIR_AS_ROOT`** 和 **`YES`**；管理员还必须核对 6 位验证码并批准。该主机默认仍为 `allowExec=false`。
2. 配对完成后，在同一 root 登录会话下下载、检查公开脚本，并按需安装系统服务：

```bash
curl -fsSLo rcm-autostart-root.sh https://mcp.example.com/agent/autostart-root.sh
less rcm-autostart-root.sh
bash rcm-autostart-root.sh install
```

安装前要求输入完整的 **`ENABLE_ROOT_AGENT`** 才会写入 `/etc/systemd/system/remote-commander-agent-root-<host-id>.service`，使用 root 拥有的 `~/.config/remote-commander-agent/<host-id>/` 配对文件、`User=root` 与 `Restart=always`。脚本检查凭据/启动文件归属 root 且组与其他用户无权限，拒绝覆盖不是本工具管理的 systemd 单元。不会接管其他用户的 Agent，也不会自动提权、新增 SSH、开放入站端口。

3. 查看或取消（均在 root 登录会话）：

```bash
bash rcm-autostart-root.sh status
bash rcm-autostart-root.sh remove
```

移除前要求输入 **`REMOVE_ROOT_AGENT`**，并停止对应 systemd 服务；不会删除 Agent 长期凭据。如需真正撤销远程授权，还必须在后台撤销对应 Agent 凭据。若本地配对文件已经被删掉，可在 `status`/`remove` 之后指定原有 `host-id`。

**安全边界：** root Agent 的 Shell 拥有完整 root 权限，不受文件根目录限制（快速配对文件根目录默认仍为 `/root`）。动态 MCP 全部服务器 Token 如果包含 `exec`、且 root Agent 主机开启 `allowExec`，后续该主机也可能自动成为高权限操作目标。因此请谨慎审批 exec，建议优先使用专门的低权限系统账号和精确的 sudo 规则。普通 Linux 用户继续使用原有 `autostart.sh`；macOS/Windows 此处未新增 root/System 服务模式。关机或断网时仍无法远程使用。

## Linux 普通用户 Agent：按需启用 sudo

普通用户 `autostart.sh install` 默认生成 `NoNewPrivileges=true` 的 systemd 用户服务，**这会阻止 sudo/suid 提权**。即使 Agent 终端已支持真正的 PTY，也无法在这种默认服务设置下运行需要提升权限的 `sudo`。如确实需要 `agent` 用户在远程浏览器终端里交互输入 sudo 密码，可明确执行 **`install-sudo`**（必须是原配对的普通账号，不能用 root 或 sudo 运行脚本）：

```bash
curl -fsSLo rcm-autostart.sh https://mcp.example.com/agent/autostart.sh
less rcm-autostart.sh
bash rcm-autostart.sh install-sudo
```

该模式需要输入 **`ENABLE_AGENT_SUDO`** 才会把当前 Agent 的用户服务改为 `NoNewPrivileges=false` 并重启。**Agent 进程仍由普通用户运行**；本工具不会自动修改 `sudoers`、给 `agent` 添加 `wheel`/sudo 用户组或设置密码。还需设备所有者作为 root 根据实际需要在 OS 中另行配置对应用户的 sudo 权限。

恢复默认安全模式时，同一普通用户执行 `bash rcm-autostart.sh install`，输入 `YES`，会重新设置 `NoNewPrivileges=true` 并重启服务。用 `bash rcm-autostart.sh status` 查看当前模式。macOS 使用用户级 LaunchAgent，没有这个 systemd 选项；Windows 终端仍为非 PTY 模式。

注意：当 MCP Token 具有动态全部服务器的 `exec` 权限，或某客户端对该主机有 `exec` 权限时，启用 sudo 兼容模式会进一步放大可执行操作的权限范围。更安全的无人值守策略是精确 sudoers 规则和 `sudo -n`；如需要密码，请通过 Remote Commander **浏览器终端**输入，不要把密码放入 ChatGPT 对话或 MCP 请求参数。
