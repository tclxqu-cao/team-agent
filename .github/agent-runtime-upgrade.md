# Agent Runtime Upgrade Automation

AgentRoam tracks only the stable npm `latest` tags for Codex, Claude Agent SDK,
and the matching OpenCode CLI/SDK pair. The daily discovery workflow processes
one Agent at a time in the fixed order Codex, Claude, OpenCode. It reserves the
next existing `X.Y.Z-preview.N` series number, applies deterministic version
changes, and opens a same-repository candidate PR plus a tracking issue.

## Required Repository Configuration

Apply and audit the GitHub repository settings.

```bash
npm run configure:agent-runtime-github -- apply --repo tclxqu-cao/team-agent
npm run configure:agent-runtime-github -- audit --repo tclxqu-cao/team-agent
```

`apply` is idempotent and never writes secrets. `audit` fails closed until every
Environment contains the required secret names below.

Create these GitHub Environments. Do not reuse credentials between them:

| Environment | Secrets |
| --- | --- |
| `agent-runtime-smoke-codex` | `PROVIDER_API_KEY` |
| `agent-runtime-smoke-claude` | `PROVIDER_API_KEY` |
| `agent-runtime-smoke-opencode` | `PROVIDER_API_KEY`, `OPENCODE_CONFIG_JSON` |
| `agent-runtime-repair` | `OPENAI_API_KEY` |
| `agent-runtime-publish-npm` | `NPM_TOKEN` |

`OPENCODE_CONFIG_JSON` must select the isolated smoke account's provider and
model. The workflow maps that Environment's `PROVIDER_API_KEY` to
`OPENCODE_API_KEY` for the isolated OpenCode process.

Allow GitHub Actions to create pull requests. Protect the default branch with
the required check `agent-runtime-candidate-check`. Create these labels:

- `automation`
- `agent-runtime-upgrade`
- `agent-runtime-active`
- `agent-runtime-candidate`
- `agent-runtime-soak`
- `agent-runtime-codex`
- `agent-runtime-claude`
- `agent-runtime-opencode`
- `agent-runtime-repair`
- `needs-human`
- `promotion-hold`

## Release Controls

The workflow publishes and verifies the candidate on npm under `preview`. It
then tags the merge commit and uploads the audited installers, release manifest,
and checksums to GitHub Releases using the job's GitHub token. The 24-hour macOS
and Windows soak begins after both publications pass verification. Promotion
moves the seven published package versions to `latest`.

If GitHub Release publication or verification fails, the published npm preview
remains available and the tracking issue is marked `needs-human`.

- Run `agent-runtime-upgrade` manually to trigger discovery.
- Add `promotion-hold` to the tracking issue to block promotion.
- Dispatch `agent-runtime-soak` to run an immediate qualifying check.
- Dispatch the publish workflow's rollback mode to restore `preview` or
  `latest` to an explicit prior version.

Local emergency release commands use `scripts/publish-agentroam-release.mjs`.
Run `preflight` and the command's `--dry-run` before an emergency write. Local
npm commands use a release-time npm token. `sync-github` uses a GitHub token.
