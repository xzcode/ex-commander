# Portable EX Commander Agent bundles

The portable package is intended for an explicitly authorized device owner. It contains a private Node.js runtime, local manager and the existing pairing/lifecycle scripts. It does not install an inbound service, create an SSH account, change the system PATH or grant execution permissions.

Target archives: Linux x64/arm64 (glibc), macOS x64/arm64, Windows x64/arm64. They are portable archives, not notarized DMGs, MSI installers or signed packages. System requirements follow the bundled Node.js runtime; Linux musl/older glibc and unsupported OS versions are not covered. Python 3 remains optional for normal file and non-PTY operations, but is needed for Unix PTY. Windows still uses pipe-based process transport.

After an actual verified release, obtain the archive and its SHA-256 from that release; verify it and extract to a permanent directory owned by your local user. No release is implied by this document.

## Local device commands

Unix: run ./ex-commander-agent from the extracted directory (Bash required for service operations). Windows: run ex-commander-agent.cmd from a normal user terminal; Windows service operations use PowerShell and respect local execution policy.

    ./ex-commander-agent version
    ./ex-commander-agent pair https://mcp.example.com
    ./ex-commander-agent list
    ./ex-commander-agent doctor HOST_ID
    ./ex-commander-agent start HOST_ID
    ./ex-commander-agent service status HOST_ID
    ./ex-commander-agent service install HOST_ID
    ./ex-commander-agent service remove HOST_ID

Replace the example origin with your controller. Pairing still requires the local owner's consent, one-time invitation and administrator PIN confirmation. Newly paired hosts do not automatically receive exec permission. Keep the bundle in place if a user service references its runtime. Windows startup registration is not proof that a process is running. Linux/macOS service removal stops only the service it manages; Windows removal disables next-login launch and the current process must be stopped by its owner. Revoking the host credential at the controller remains the server-side access control.

The ordinary portable manager refuses Unix root pairing/start/service/update. Existing separately confirmed Linux root enrollment and root-service instructions are unchanged.

## Version check and updates

    ./ex-commander-agent update-check HOST_ID
    ./ex-commander-agent update HOST_ID

Version check compares installed components against a manifest from the exact paired controller over TLS (HTTP loopback for development). No credential is sent to this public asset endpoint. A matching checksum is not proof of online status. The controller must expose the new manifest; older controllers are not silently upgraded.

Update is local and interactive: stop the Agent and any supervisor/service first, then explicitly confirm UPDATE_STOPPED_AGENT. Changed native components are downloaded with bounded size, no redirects, and SHA-256 validation against the same trusted controller. The JavaScript is syntax-checked; existing files are backed up, replacement failures attempt restoration, and pairing tokens/launchers are not modified. This is not a signed independent update channel and does not detect every running foreground process. Do not update from an untrusted controller or restart after a failed recovery until files are inspected. No unattended update, auto-restart, automatic privilege elevation or root-service migration is performed. Existing advanced Unix upgrade and root-specific workflows remain available.

## Packaging

Run python3 scripts/package-agent.py --target linux-x64 after reviewing the pinned official Node release and upstream LICENSE. The build verifies official SHA-256 checksums over HTTPS and copies only the runtime executable and license from the archive; it does not execute the downloaded runtime during packaging. The package workflow requires a version tag matching the verified master commit; archive checksums and a draft GitHub release are produced only after that gate. No unsigned package should be represented as notarized or independently authenticated.

Actual device compatibility, signed Windows/macOS installers, complete ARM testing and independent distribution review remain separate acceptance gates.
