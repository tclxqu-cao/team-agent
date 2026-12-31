# AgentRoam

[简体中文](README.md) · [Quick start](#quick-start) · [Develop from source](#develop-from-source)

AgentRoam brings local AI agents, terminal sessions, files, and remote desktop control into one workspace. Start a task on your desktop and pick it up from a browser, phone, or tablet.

## Main Features

### Core Capabilities
- **Multi-Agent Runtime Support**: Integrates Customer Agent, Codex, Claude Code, OpenCode, DeepSeek Harness, Qoder, ZCode, WorkBuddy, VS Code Copilot, Grok CLI, and Antigravity CLI (AGY), providing a unified access layer and session management.
- **Smart Context Management**: Supports context compression, token estimation, and pagination retrieval of conversation history to improve model response quality in long conversation scenarios.
- **Tool System**: Built-in tools for file operations, search, code editing, web scraping, etc., supporting remote MCP tool extensions.
- **Session Persistence**: SQLite persistent storage, supporting session history recovery and cross-session context inheritance.

### Interaction Capabilities
- **Voice Interaction**: Integrates capabilities such as ASR speech recognition, wake word detection, and voice commands.
- **Multiple clients**: Continue sessions from the Electron desktop app, Web/PWA, or terminal UI.
- **Goal Queue**: Supports queuing, sorting, and status tracking of session goals, enabling multi-round iteration for complex tasks.
- **Remote access**: Use the host's terminal, files, and desktop from a paired browser or phone.
- **AIHub**: Compare responses from signed-in AI websites and use them as model providers for Customer Agent.

### My Bots

Open **我的 Bot** (My Bots) in the Web console to create a Bot with its own model, instructions, memory, and skills. Each Bot can keep multiple conversations and delegate work to configured agents in a selected project. Its settings control which engines it can use and how delegation is approved. Progress and results appear in the conversation.

### Agent Group Chat

Create a group for a project with one coordinator and multiple members. Send a goal to the group, and the coordinator breaks it into tasks, assigns members, manages dependencies and parallel work, and organizes delivery. Mix Customer Agent, Codex, Claude Code, OpenCode, DeepSeek Harness, Qoder, ZCode, WorkBuddy, VS Code Copilot, Grok CLI, and Antigravity CLI (AGY), or add the same Agent type more than once with different models and roles, such as implementation, review, and testing.

- **Member configuration**: Choose each member's Agent, model, name, and role. Leave roles blank for the coordinator to assign.
- **Visible progress**: View member replies, task status, and results, including queue reasons when tasks wait for dependencies or an available working directory.
- **Task controls**: Add requirements during execution, answer Agent questions, stop a discussion, or use **继续协作** (Continue collaboration) to resume it.
- **Saved discussions**: Start separate discussions within a group and reopen their history below the member list. Group settings, messages, and task records are stored in the local database and remain available after closing a tab or refreshing.
- **File links and long messages**: Click file paths to view deliverables, and expand or collapse long messages.
- **Group dashboard**: Search by group name, member, or working directory; open, edit, or delete groups. Stop active discussions before changing group settings or deleting a group. Group setting changes apply to new discussions while existing discussion records are retained.

To get started:

1. In the Web console, open the avatar menu → **配置顶部工具** (Configure top tools), enable **群聊看板** (Group chat dashboard), then click its toolbar icon. On desktop, open **群聊看板** from the left sidebar.
2. Click **新增群聊** (Add group), choose a working directory, configure the coordinator and members, and set the maximum parallel tasks if needed. Selected Agents must be configured and available.
3. Send a goal in the group and follow execution and results. Reopen the group from the dashboard or the sidebar group list to continue later.

## Quick Start

The published npm preview supports macOS on Apple silicon and Windows 10/11 x64 with Node.js 22.22.0 or later.

```bash
npx agentroam@preview
```

On the computer running AgentRoam, open `http://127.0.0.1:<port>` to enter the Web console directly. LAN and public addresses require device pairing. AgentRoam attempts a Cloudflare HTTPS tunnel and falls back to LAN access if the tunnel fails or times out. For local or LAN access, run `npx agentroam@preview --local-only`.

[AgentRoam operations guide](docs/agentroam-operation-guide.md) covers background service installation, device pairing, and remote desktop permissions.

## Develop from source

Install Git, Node.js 22.22.0 or a newer supported version, and Bun 1.3.10.

```bash
git clone https://github.com/tclxqu-cao/team-agent.git
cd team-agent
bun install --frozen-lockfile
bun run dev
```

The Bun lockfile resolves dependencies from the public npm registry. On first launch, the desktop app downloads the platform binary from Electron's GitHub Releases. Set `HTTPS_PROXY` if your network uses a proxy for GitHub.

`bun run dev` builds workspace dependencies, the CLI, and the WebApp before starting the gateway and desktop. Open `http://127.0.0.1:3000` on the same computer to enter the Web console directly.

Run individual components from the repository root as needed:

```bash
bun run dev:server   # Build dependencies and WebApp, then start the gateway
bun run dev:desktop  # Desktop UI, using an existing gateway
bun run dev:webapp   # WebApp hot reload, defaulting to port 5175 and the gateway on port 3000
```

To start the desktop app with a static renderer, run `bun run --cwd packages/desktop start`. This builds the renderer before opening Electron. Opening an existing macOS development app without a static renderer starts a local Vite server to load the interface.

The source launcher lists pairing routes at startup and connects a public tunnel when you choose a public route or click **Enable public connection**. It binds to loopback by default. To allow direct LAN access, run `HOST=0.0.0.0 bun run dev:server`. Remote devices still need to pair.

Cloudflare uses the binary from its platform package or `cloudflared` on PATH. To select a self-hosted HTTPS relay, set `AGENTROAM_HTTPS_RELAY_URL`.

To pair by entering a numeric code, generate one from the repository root and follow the prompts.

```bash
node packages/cli/bin/agentroam.mjs pair --data-dir ./packages/server --no-qr
```

If you set `AGENT_DATA_DIR`, use that directory for `--data-dir`. Install and sign in to agent engines such as Codex as needed.

### Checks and build

```bash
bun run test   # Vitest
bun run lint   # TypeScript checks
bun run build  # Workspace dependencies, WebApp, gateway, and desktop
```

## Project structure

| Workspace | Responsibility |
| --- | --- |
| `packages/server` | Local HTTP, SSE and WebSocket gateway, API routes and device pairing |
| `packages/cloud` | Accounts, devices, cloud workspaces, administration and relay |
| `packages/desktop` | Electron main, preload, React renderer and OS integration |
| `packages/webapp` | Browser and PWA client served at `/app/` |
| `packages/mobile` | Android and iOS shells for the WebApp |
| `packages/cli` | CLI launcher, background services, pairing and tunnels |
| `packages/sdk` | AgentRoam web embed SDK. New sessions default to CA and existing sessions retain their engine. |
| `packages/website` | Static product website |
| `packages/core` | Cross-module contracts, platform policies, SQLite connections and migrations |
| `packages/shared` | Cross-client contracts and UI |
| `packages/agents/ca-agent` | CA engine, providers, tools, App Server, CLI, TUI and local CA client (`ca-agent/sdk`) |
| `packages/agents/native-runtime` | Native agent adapters, session discovery and runtime broker |
| `packages/capabilities/memory` | Memory service, keyword scoring, SQLite and external providers, local runtime |
| `packages/capabilities/channels` | Channel protocol and providers |
| `packages/capabilities/collaboration` | Groups, discussions, scheduling, persistence, channel bindings and shared rooms |
| `packages/capabilities/remote-desktop` | Remote desktop control, media transport, shared UI and native helpers for macOS and Windows |
| `packages/capabilities/computer-use` | Computer observation, actions and relay |
| `packages/capabilities/phone-use` | Phone automation agent |
| `packages/capabilities/voice` | Speech recognition and wake word service |
| `packages/distribution` | Platform-specific runtime, cloudflared and tailscale packages |

## Further reading

- [Installation, pairing, and remote access](docs/agentroam-operation-guide.md)
- [Agent integration and remote desktop architecture](docs/agent-integration-and-remote-control.md)
- [Core technology](docs/core-technology.md)
- [CLI usage and releases](packages/cli/README.md)
