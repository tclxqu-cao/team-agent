import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function workflow(name) {
  return readFile(resolve(root, ".github/workflows", name), "utf8");
}

test("candidate publication requires authenticated smoke on macOS and Windows", async () => {
  const source = await workflow("agent-runtime-candidate-check.yml");
  assert.match(source, /authenticated-smoke:[\s\S]*os: \[macos-14, windows-2022\]/);
  assert.match(source, /environment: agent-runtime-smoke-\$\{\{ needs\.metadata\.outputs\.agent \}\}/);
  assert.match(source, /failureCategory: "authentication"/);
  assert.match(source, /Missing PROVIDER_API_KEY in agent-runtime-smoke-\$AGENT/);
  assert.match(source, /needs: \[metadata, static-checks, macos-package, windows-install, authenticated-smoke\]/);
  assert.doesNotMatch(source, /(?:codex|claude|opencode)-smoke:[\s\S]*runs-on: ubuntu-24\.04/);
});

test("publishes audited installers to GitHub and starts soak after both publications pass", async () => {
  const source = await workflow("agent-runtime-publish.yml");
  assert.match(source, /github-release:\n    needs: \[authorize, npm-publish\]/);
  assert.match(source, /begin-soak:\n    needs: \[authorize, npm-publish, github-release\]/);
  assert.match(source, /sync-github[\s\S]*--commit "\$MERGE_SHA" --tag-only/);
  assert.match(source, /needs\.github-release\.result == 'failure'/);
  assert.match(source, /state: "soaking"/);
  assert.match(source, /retention-days: 30/);
  assert.match(source, /desktop-macos:[\s\S]*package:desktop:mac/);
  assert.match(source, /desktop-windows:[\s\S]*package:desktop:win/);
  assert.match(source, /Object\.values\(manifest\.installers\?\.desktop \?\? \{\}\)/);
  assert.doesNotMatch(source, /manifest\.installers\.map/);
});

test("soak keeps hold, window, freshness, promotion, and rollback gates", async () => {
  const source = await workflow("agent-runtime-soak.yml");
  assert.match(source, /if \(process\.env\.HOLD === "true"\)/);
  assert.match(source, /\[0, 1, 2, 3\]\.every/);
  assert.match(source, /now - stamp <= 2 \* 60 \* 60 \* 1000/);
  assert.match(source, /rollback-preview --to "\$TARGET"/);
  assert.match(source, /promote-latest --version "\$VERSION"/);
});

test("repair remains pinned, scoped, and bounded to two attempts", async () => {
  const source = await workflow("agent-runtime-repair.yml");
  assert.match(source, /--pattern "agent-runtime-candidate-smoke-\*-\$HEAD_SHA"/);
  assert.match(source, /Configure PROVIDER_API_KEY in agent-runtime-smoke-/);
  assert.match(source, /uses: openai\/codex-action@[0-9a-f]{40}/);
  assert.match(source, /fromJSON\(steps\.metadata\.outputs\.attempts\) < 2/);
  assert.match(source, /safety-strategy: drop-sudo/);
  assert.match(source, /sandbox: workspace-write/);
  assert.doesNotMatch(source, /\$\{\{\s*secrets\.(?:NPM_TOKEN|PROVIDER_API_KEY)/);
});
