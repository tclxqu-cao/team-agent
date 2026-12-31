# AgentRoam

AgentRoam is a Bun monorepo for a local agent gateway, Electron desktop app, browser and mobile clients, and the `agentroam` CLI.

## Workspace boundaries

| Directory | Responsibility |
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

The root `package.json` lists the Bun workspaces. The phone agent and Tailscale packages are maintained separately. Keep package imports independent of directory names.

## Key Patterns

- Keep storage replaceable. Domain rules stay independent of storage. Application services depend on repository interfaces. Put SQL, driver calls and row mapping in infrastructure, and select adapters at the host or provider entry point. Preserve transaction boundaries when replacing adapters.
- Keep domain dependencies behind interfaces. The CA App Server assembles `AgentBuilder` and executes `AgentLoop` in its own process. AgentRoam calls the CA local protocol and supplies platform tools through its host adapter.
- Import cross-workspace types and runtime APIs through the package's declared entry points. Place shared client contracts in `packages/shared/src/contracts/`.
- Use the gateway's local browser authorization for direct loopback access, device pairing for LAN and public access, and service discovery for desktop and CLI credentials. The WebApp reuses desktop renderer components.

## Local development

Run commands from the repository root. Use Node.js 22.22.0 or a newer supported version and Bun 1.3.10. The Bun lockfile uses the public npm registry.

```bash
bun install --frozen-lockfile
bun run dev           # Gateway and desktop with workspace and WebApp builds
bun run dev:server    # Open http://127.0.0.1:3000 directly on this computer
bun run dev:desktop   # Desktop with an existing gateway
bun run dev:webapp    # Browser hot reload against the local gateway
bun run lint
bun run test
bun run build
```

Verify changes through the affected entry point. Use the [source setup instructions](README.en.md#develop-from-source) when checking a fresh checkout.

## Git Push Policy

- This project uses standard Git for commits and pushes. Do not run `git-ai`, create AI attribution checkpoints, or sync `refs/notes/ai`.

## npm Publishing Policy

- Publish npm packages with an npm access token supplied at release time. Do not use the browser WebAuthn publishing flow.
- Never store or commit the token. Put it in a permission-restricted temporary npm user config, clear that file when publishing exits, and leave the global `.npmrc` unchanged.
- Always publish against `https://registry.npmjs.org` with public access. Local token-based publishes must pass `--provenance=false`; the dist-tag must match the release target (`preview` for prereleases).
- Publish platform dependency packages before the `agentroam` launcher, then verify dist-tags and exact versions from the official registry.

## Incremental CLI Releases

- Default to incremental npm releases: `npm run plan:cli -- --base <last-published-source-commit> --version <new-version>`, then `npm run pack:cli -- --base <same-commit> --version <same-version>` in an isolated release checkout.
- Review the plan's per-package reasons. Shared inputs conservatively rebuild dependent packages. Unchanged packages retain the baseline launcher's exact dependency versions and are downloaded from the official registry; an unavailable reused version blocks the release rather than falling back silently.
- Run tarball audits and fresh-install verification, then use `publish-agentroam-release.mjs publish-preview` with the generated release manifest. Only changed packages are uploaded, platform dependencies before the launcher. Reused package tags are left untouched.
- Do not bump all platform package versions merely to match the launcher. `pack:cli:all` remains an explicit full-build path, not the default release command.
