# 原生 Agent 模式：无需 SSH 的远程主机控制

## 与旧版反向 SSH Agent 的区别

原生 Agent（`transport=native`）运行在被管理电脑上的当前操作系统用户会话中，通过出站 HTTPS/WebSocket 连接自托管控制器。它直接使用 Node.js 内置的文件系统和子进程接口执行经过授权的操作，不需要安装或启动 SSH Server，不需要 SSH 用户名、SSH 密码、SSH 密钥或 SSH 主机指纹，也不需要固定公网 IP 或入站端口。

旧模式 `ssh`（控制器直接连接 OpenSSH）及 `agent`（Agent 反向转发本机 OpenSSH）保持可用，不影响现有主机。

## 最简首次配对

1. 在 [EX Commander 后台](https://mcp.example.com/) 的「主机管理」点击 **快速配对新设备**，为设备命名并生成一次性邀请链接（15 分钟内有效）。
2. 在**要接入的电脑本机**打开链接，直接复制页面显示的**一条 macOS/Linux 或 PowerShell 命令**运行。启动脚本会自动检测 Node.js 22.12+；不存在时明确询问授权，从 nodejs.org 下载官方 Node.js 24.22.3、校验 SHA-256，并安装在当前用户目录。无需手动先安装 Node、sudo 或管理员权限。随后启动配对程序。
3. 设备所有者在本机终端输入 **YES** 表示明确授权，粘贴页面的临时配对码。
4. 目标电脑显示六位确认码。管理员在后台输入并审批。未审批前，设备不能被控制。
5. 审批后自动创建 `native` 主机、生成仅在设备本地保存的 Agent 凭据，安装程序下载 `/agent/remote-commander-native.mjs` 并启动长连接。
6. 新主机出现在后台，自动显示在线状态。SSH/证书/账号密码均不需要填写。默认 `allowExec=false`，可先使用文件浏览和精确编辑；若确实需要终端，管理员再主动启用 `exec`。

**首次连接必须由设备所有者在本机安装/启动 Agent，并进行明确授权。纯浏览器无法获得本地文件/终端权限。**

## 本机 Agent 的保存与重启

快速配对会在当前用户家目录建立 `~/.config/remote-commander-agent/<host-id>/`，包含：

- `agent-token`：设备的长期凭据（Unix 0600 文件，Windows 依赖 NTFS ACL）。
- `remote-commander-native.mjs`：可审查的 Node.js 原生 Agent。
- `start-agent.mjs`：运行入口，含 HTTPS 地址和本机路径，不包含明文 Token。

首轮批准后会自动启动，断线后按延迟重连。若需要设备重启后自动上线，应**经设备所有者同意**配置当前用户级 systemd/launchd/任务计划程序；当前安装器不自动注册系统级开机服务，也不静默获得管理员权限。

在一台本机上重新启动：

```bash
node ~/.config/remote-commander-agent/<host-id>/start-agent.mjs
```

如需解除授权：在后台撤销该主机的 Agent 凭据；本机退出 Agent 进程，并移走对应令牌目录。注意：删除本地文件不会自动删除数据库中的后台主机记录；后台撤销后会断开正在使用的会话。

## 原生权限、安全和限制

- **权限：** 控制中心仍检查登录身份、主机授权、MCP Token 的 `read/write/exec` 授权与审计；Agent 只使用它所在系统用户拥有的权限。绝不自动提权，也不会允许匿名远程执行。
- **文件范围：** Agent 本地固定根目录默认为启动用户的家目录，控制中心配置的主机允许根目录只能进一步收窄，不能扩大本地范围。使用 `realpath` 与符号链接检查防止正常的目录逃逸。
- **终端权限：** 新配对主机默认禁止 `exec`；开启后，Shell 可使用该操作系统账号的所有权限，**并不受文件根目录限制**。只为可信操作者和 MCP 客户端授权。
- **操作能力：** 文件浏览、文本读取/写入、版本校验、精确替换、目录建立、文件移动、二进制上传/下载、字面量内容/文件名搜索、基本子进程启动、输入、输出与终止。
- **功能限制：** 原生终端第一版采用 Node.js 标准输入输出管道而非完整 PTY，依赖交互式终端能力的程序可能表现不同；尚不支持原生模式的 `tmux` 持久作业与正则搜索（字面量搜索已支持）。运行中的原生进程在 Agent 断线后将停止；用户如果希望长时间独立运行任务，应使用系统级任务管理器或保留旧 SSH/tmux 模式。
- **协议：** 原生 Agent 使用独立的 `rcm-native-v1` WSS 子协议；请求/响应分块、每 Agent 并发限制、超时和缓冲限制保留。原有 `rcm-agent-v1` 反向 SSH 隧道协议不变。
- **测试覆盖：** CI 使用一次性测试库和目标主机临时用户目录验证快速配对、密钥审批、原生 WSS、文件、搜索、授权终端、撤销及旧 SSH/MCP 不回归。真实 Windows 与 macOS 仍需真机验收。

## 自托管端点示例

管理后台：`https://mcp.example.com/`

新 Agent 连接：`wss://mcp.example.com/agent/connect?hostId=<host-id>`

MCP：`https://mcp.example.com/mcp`

所有入口可共享标准 HTTPS 443/TCP；Agent 不需要目标机器的入站端口。

## 一条命令自动安装 Node.js

后台在生成邀请码后，直接显示系统切换按钮、可复制的安装命令、一次性配对码和管理员批准步骤；不要求另外打开邀请网页。独立邀请链接继续保留，可发给另一台电脑。

macOS/Linux 使用 `/agent/bootstrap.sh`，Windows PowerShell 使用 `/agent/bootstrap.ps1`。脚本检查当前系统是否存在 Node.js **22.12+**；有则复用，没有时明确询问后从 Node.js 官网下载官方发行包，按官网 SHA-256 校验，并安装到**当前用户目录**（Unix `~/.local/share/remote-commander/runtime`，Windows `%LOCALAPPDATA%/RemoteCommander/Runtime`）。不会覆盖系统 Node、不修改全局 PATH、不开 SSH，也不会静默安装开机服务。无法下载官方文件或架构不支持时会报错，而不是绕过校验。当前新安装流程针对常见 macOS/Linux x64/ARM64 和 Windows x64/ARM64，仍需真机验收。

使用 `/pair/` 独立邀请页时，也会显示相同的一条命令；敏感邀请密钥仍作为单独的复制项显示，避免放入 shell 参数或命令历史。

## Linux root Agent（仅明确授权时）

对确有系统管理员操作需求的自有服务器，可以在目标 Linux root 登录终端下独立完成原生 Agent 配对。为了防止误操作，root 配对要求额外输入 `PAIR_AS_ROOT`，再执行常规的 `YES` 与后台验证码审批；原生主机仍默认关闭 `exec`。若希望 root Agent 随服务器开机、无交互登录也自动上线，需要在 root 终端显式运行独立的 `/agent/autostart-root.sh`，安装需输入 `ENABLE_ROOT_AGENT`。系统服务不复用普通用户 Agent 的凭据，不会默默提升权限。

root Agent Shell 能执行系统管理员操作，不受 `/root` 文件根目录限制；动态 MCP Token 的 `exec` 能力也可能作用于将来新添加的 root Agent 主机，因此务必只向可信客户端开放执行权限。详细命令、停止与撤销方法见 [AGENT_AUTOSTART.md](AGENT_AUTOSTART.md)。

## Linux/macOS Native Agent PTY（交互式 sudo，2026-11-19）

原生 Agent 现在能使用 Python 3 标准库 `pty.fork` 创建真正的控制终端。浏览器「远程终端」默认发送 `pty=true`，支持交互式 `sudo` 密码提示（密码输入由 PTY 禁止回显）、终端大小调整、Ctrl+C 与终止后的进程组清理。通过 MCP 工具启动交互会话时须显式指定 `pty: true`，并使用已有 `interact_with_process` 交互；未指定 PTY 的普通命令继续走原来的无 PTY 管道，不受影响。Windows Native Agent 仍保留原模式，暂未支持完整 ConPTY。

**依赖与部署边界：** Linux/macOS 目标设备需要 `python3`，并能导入 `pty, fcntl, termios, selectors`（全部标准库）。控制中心不运行 root PTY，也不会安装 Python、设置 sudoers、改变 Agent 所在系统用户、授予新 MCP 权限或创建持久后台终端。Agent 终端仍有会话上限（默认 1 小时），关闭 Agent 后进程会终止；Native durable/tmux 仍未实现。

**已经配对的普通用户无需重新配对：** 在目标服务器上切换到当时配对的用户（例如 `su - agent`），从**对应的控制中心地址**下载审查 `/agent/upgrade.sh`，然后执行（旧 `:18443` 配对须使用原来的 `:18443` 地址）：

```bash
curl -fsSLo rcm-upgrade.sh https://mcp.example.com/agent/upgrade.sh
less rcm-upgrade.sh
bash rcm-upgrade.sh https://mcp.example.com
```

脚本检查配对用户和源地址，要求输入 `UPGRADE_AGENT`，下载两份源码、完成 Node/Python 语法校验，再备份旧版 Agent 并原子替换文件。只重启当前用户受 EX Commander 管理的 systemd 用户服务或 macOS LaunchAgent；未配置自启时须自行重启原来启动的 Node 进程。下载或验证失败不会删除配对 Token，旧版备份保存在同一设备目录。

**sudo 安全建议：** PTY 支持在浏览器输入 sudo 密码，前提是 `agent` 用户已由系统管理员配置 sudo 权限、具有有效密码且 sudo 策略允许交互。**不要把 sudo 密码放入 ChatGPT 对话、MCP 工具参数或脚本。** 若自动化确实需要 sudo，建议用单独精确的 sudoers 规则、`sudo -n` 执行，避免 `NOPASSWD: ALL`。所有操作依然要求主机 `allowExec` 和调用者的 `exec` 授权。

### Linux systemd 与 sudo 的额外注意点

现有用户级 `autostart.sh install` 默认设置 `NoNewPrivileges=true`，这个标志会阻止 sudo/suid 提权，**与是否存在 PTY 无关**。只有用户明确选择 `autostart.sh install-sudo` 并输入 `ENABLE_AGENT_SUDO`，才会用 `NoNewPrivileges=false` 重装并重启同一个普通用户 systemd 服务；不会代替 Linux 系统管理员配置 sudoers。后台「快速配对新设备 → Linux sudo（高级）」可直接复制命令。默认继续采用安全模式；更多说明见 [登录自启文档](AGENT_AUTOSTART.md)。

公开版本需要在目标操作系统上独立验证，不能以既有部署记录代替验证。

## Portable Agent manager

See [Agent bundles](AGENT_BUNDLES.md) for bundled Node.js, local diagnostics, service management and explicit component updates. Existing pairing directories, credentials and advanced root instructions remain unchanged.
