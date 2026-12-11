# Remote Commander outbound Agent

This standalone Node.js 22+ script lets a private/NAT host **initiate** an authenticated WebSocket connection to Remote Commander over HTTPS, then relays multiplexed SSH connections to a **local loopback SSH server**. No inbound ports or fixed public IP are required on the target host.

The Agent is intentionally a transport, **not a second privileged command runner**. The controller must still authenticate with the target's existing SSH username/credential, verify the pinned SSH host key, and enforce per-host `read`/`write`/`exec` grants. Keep SSH `exec` disabled on hosts that only need file operations.

## On the controller's Web UI

1. Create a restricted SSH credential. Obtain the target SSH server host public-key SHA256 fingerprint independently; do not copy a fingerprint from an untrusted first-connection prompt.
2. Add a **主动 Agent** host with a stable host ID; its SSH address is set to `127.0.0.1` because transport goes through the Agent. Enter the real SSH username, fingerprint, permitted SFTP roots and operating system.
3. Click **生成 Agent 激活码** on that host. The code is returned once and expires in 15 minutes; generating another invalidates the previous unredeemed code.
4. Copy the one-time code to a protected *local file* on the target host. **Do not put passwords or activation codes into command-line arguments, browser URLs, Git history or chat logs.**

## On the target host

You need **Node.js 22+** and a running local **OpenSSH Server** (Linux `sshd`, macOS Remote Login, or Windows OpenSSH Server). Make sure your SSH account can log in locally and its SFTP subsystem works; on Windows adjust roots to OpenSSH SFTP paths such as `/C:/Users/deploy`.

Linux/macOS (replace `home-01` with the actual host ID). The following snippet requires Bash:

```bash
mkdir -p "$HOME/.config/remote-commander-agent"
chmod 700 "$HOME/.config/remote-commander-agent"
umask 077
# Save the single-use activation code without printing it to console:
read -r -s CODE
printf '%s\n' "$CODE" > "$HOME/.config/remote-commander-agent/enrollment"
unset CODE
chmod 600 "$HOME/.config/remote-commander-agent/enrollment"
export RCM_CONTROLLER_URL=https://mcp.example.com
export RCM_HOST_ID=home-01
export RCM_SSH_PORT=22
export RCM_AGENT_TOKEN_FILE="$HOME/.config/remote-commander-agent/agent-token"
export RCM_ENROLLMENT_TOKEN_FILE="$HOME/.config/remote-commander-agent/enrollment"
node agent/remote-commander-agent.mjs
```

The script exchanges the one-time code for a long-lived credential, writes it to `RCM_AGENT_TOKEN_FILE` (mode 0600), deletes the enrollment file after successful storage, and reconnects automatically whenever the outbound connection is interrupted. Future starts only require `RCM_CONTROLLER_URL`, `RCM_HOST_ID`, `RCM_SSH_PORT` and `RCM_AGENT_TOKEN_FILE`.

Run the process as an **unprivileged user**, using systemd on Linux, launchd on macOS or Task Scheduler/a process supervisor on Windows for automatic restart. Never run the Agent as root solely for SSH tunneling. Windows credential-file ACLs must be restricted manually to the current account because POSIX `0600` does not set Windows ACLs.

To revoke a lost Agent credential, click **撤销 Agent** in the Web UI and issue a new enrollment code. The controller disconnects active tunnels on host changes/revocation.

## Deployment / boundaries

- Controller: `https://mcp.example.com`, Agent websocket path `/agent/connect`.
- Target host: outbound HTTPS/WSS only. No fixed or inbound public IP is required.
- Each Agent only connects to `127.0.0.1` or `::1` on its own host, configured with `RCM_SSH_PORT`. It cannot be used to forward arbitrary addresses.
- Credentials are authenticated during websocket upgrade, hashed at rest in MongoDB, never shown again after enrollment. Do not store or paste these in issue trackers.
- Max 32 concurrent tunnels per Agent, 16 KiB payload segments and bounded websocket buffers.
- Host connectivity still depends on being able to reach the controller. Offline hosts cannot be controlled until they reconnect.
- The first implementation requires a preinstalled SSH server; it does *not* replace SSH with a standalone terminal implementation.
