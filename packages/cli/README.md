# AgentRoam

Zero-install mobile remote terminal and file console. **No desktop app, no VPN** — scan a QR code and open the web console from your phone.

## Requirements

- **Node.js >=22.22.0** (no upper version bound)
- macOS arm64 or Windows 10/11 x64

The release is assembled on macOS arm64. Windows does not need Bun, Python,
Visual Studio Build Tools, or `node-gyp`; its prebuilt native runtime is verified
on a real Windows runner before release.

## Quick start

```bash
npx agentroam@preview
```

Or install from the release tarballs. `<version>` is per-file: platform packages
may each reuse an older version, so use the actual file names from `dist/cli-release`.

```bash
npm install ./agentroam-cloudflared-darwin-arm64-<version>.tgz \
  ./agentroam-runtime-darwin-arm64-<version>.tgz \
  ./agentroam-tui-darwin-arm64-<version>.tgz \
  ./agentroam-<version>.tgz
npx agentroam
```

Windows PowerShell:

```powershell
npm install ./agentroam-cloudflared-win32-x64-<version>.tgz `
  ./agentroam-runtime-win32-x64-<version>.tgz `
  ./caoqu-agentroam-tui-win32-x64-<version>.tgz `
  ./agentroam-<version>.tgz
npx agentroam
```

On the computer running AgentRoam, open its `127.0.0.1` address using the port
shown in the terminal or in `agentroam service status`. The local console opens
without device pairing.

LAN and public addresses require device pairing on first visit. AgentRoam tries a
bundled **Cloudflare Quick Tunnel** for up to 30 seconds and falls back to LAN
access if it fails or times out. Run `agentroam pair` for a one-time authorization
QR code, or `agentroam pair --no-qr` for an eight-digit code. Both expire after
five minutes. Scan the QR code, or enter the digits in the browser and approve
the matching phrase in the terminal.

## Commands

```bash
agentroam                 # start (default)
agentroam doctor          # check native modules and install Codex if missing
agentroam version
agent-tui                 # start the bundled terminal Agent UI
```

## Install and run in the background

Run the Shell installer on macOS or the PowerShell installer on Windows
from the project directory AgentRoam should expose. The installer verifies or
installs a compatible Node and the matching CLI, registers the current-user service, starts
it, checks readiness, and prints the access URL. Set `AGENTROAM_ROOT` to select a
different root explicitly. The current directory, including the home directory, is accepted.

The installer reuses the active Node when it meets the minimum version. Otherwise
it checks nvm-sh on macOS and nvm-windows on Windows and uses the highest
compatible installed version. The service records that executable without
changing the user's global or active NVM version. A private Node 22.22.0 is
downloaded only when no compatible installed Node is available. Higher Node
versions are never rejected or downgraded solely because of their major version.

The service keeps running after the terminal closes, restarts after failure, and
starts again when the user logs in. macOS uses a user LaunchAgent; Windows uses a
current-user Task Scheduler task. Neither requires administrator privileges.
Re-running the installer automatically stops and replaces an existing
AgentRoam user service before starting the new version. Session data, pairing
state, managed runtimes, and service logs are preserved during the upgrade.

```bash
agentroam service status
agentroam service start
agentroam service stop
agentroam service url
agentroam service logs
agentroam service restart
agentroam service uninstall
```

The current phone URL is stored privately at `~/.agentroam/tunnel.url`.
Cloudflared keeps the same Quick Tunnel hostname while its process reconnects;
a full service or computer restart creates a new random hostname. Re-run the
installer after moving or replacing Node/npm so the service receives
the new absolute executable paths.

Both foreground `agentroam start` and the background service prevent idle system
sleep for as long as they run. The display can still dim and turn off normally.
Stopping AgentRoam releases the assertion. Lid close, explicit sleep,
hibernation, shutdown, and low-battery forced sleep remain controlled by the OS.

## Options

| Flag | Description |
|------|-------------|
| `--root <path>` | Workspace root (repeatable). Default: cwd |
| `--local-only` | Skip tunnel; LAN/localhost only |
| `--relay auto` | Cloudflare, then LAN on failure or timeout (default) |
| `--relay cloudflare` | Cloudflare only, then LAN |
| `--relay pinggy` | Pinggy only, then LAN |
| `--relay custom --tunnel-command "<cmd>"` | Your own tunnel command |
| `--no-qr` | Don't print QR code |
| `--port <n>` | Fixed local port |
| `--data-dir <path>` | State directory (default: `~/.agentroam`) |

The platform cloudflared binary is installed from npm after size and SHA-256 verification, so startup does not download from GitHub. Automatic mode attempts Cloudflare for at most 30 seconds, including connection and public health checks. Any failure falls back directly to LAN, where the phone must be on the same local network. Pinggy is only used when explicitly selected with `--relay pinggy`; a failed explicit relay also falls back to LAN.

Startup reuses a compatible installed Codex CLI. Only when none is found does it install `@openai/codex@latest`; Codex preparation is limited to 180 seconds. Installed OpenCode is reused, and missing OpenCode is skipped without downloading. If Codex installation fails or times out, the local service still starts with an explicit warning that Codex sessions are unavailable. Run `agentroam doctor` to repair Codex, then restart the service. Remote desktop uses the bundled native runtime and still requires system authorization.

## What's included

- Next.js **standalone** web gateway + WebSocket PTY server
- `@agent/core` bundled runtime
- Optional platform **cloudflared** package (verified size + SHA-256 before execution)
- Optional platform **agent-tui** package (Node >=22.22.0 bundle; Bun is not required)
- **Pairing token** + secure cookies behind HTTPS tunnel

Not included: Electron desktop app, SDK, dev `.env`, session caches.

## Release verification (maintainers)

```bash
npm run fetch:cloudflared
npm run pack:cli:all
node scripts/verify-cli-install.mjs --artifacts dist/cli-release --node /path/to/node22
node scripts/verify-cli-tunnel.mjs --artifacts dist/cli-release --node /path/to/node22 --provider auto
```

`dist/cli-release` contains seven tarballs plus `SHA256SUMS`. CI uploads this
directory from macOS and downloads the same files on Windows for SQLite,
PowerShell/ConPTY, cloudflared, local server, and webapp smoke tests.
