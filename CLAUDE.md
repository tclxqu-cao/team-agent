# AgentRoam

AgentRoam is a Bun monorepo for a local agent gateway, Electron desktop app, browser and mobile clients, and the `agentroam` CLI.

## Workspace boundaries

| Workspace | Responsibility |
| --- | --- |
| `packages/core` | Shared contracts, platform policies, and platform persistence |
| `packages/ca-agent` | CA domain and engine, model providers and tools, session storage, App Server, CLI, TUI, and SDK |
| `packages/native-runtime` | Native engine adapters, session discovery, and the runtime broker |
| `packages/server` | Next.js routes and the HTTP/SSE/WebSocket gateway in `ws-server.mjs` |
| `packages/desktop` | Electron main, preload, and the React renderer |
| `packages/webapp` | Browser/PWA entry point, served by the gateway at `/app/` |
| `packages/shared` | Cross-client contracts and UI |
| `packages/computer-use` | Platform adapters for computer use |
| `packages/cli` | CLI launcher, background services, pairing, and remote access |

## Key Patterns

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
