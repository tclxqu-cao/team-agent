import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { planRelease, buildCommands, prepareRelease, readReleasePlan } from "./incremental-cli-release.mjs";
import { RELEASE_PACKAGE_NAMES as names, RELEASE_PACKAGE_DIRECTORIES as directories } from "./agentroam-release-lib.mjs";

const baselinePackages = names.map((name) => ({ name, version: "0.2.0-preview.20", ...(name === "agentroam" ? { optionalDependencies: Object.fromEntries(names.slice(0, -1).map((name) => [name, "0.2.0-preview.20"])) } : {}) }));
const plan = (paths) => planRelease({ base: "baseline", version: "0.2.0-preview.21", baselinePackages, changes: paths.map((path) => ({ path, before: "old", after: "new" })) });
const changed = (result) => result.packages.filter((item) => item.changed).map((item) => item.name);

test("CLI-only change builds only launcher and keeps four previous versions", () => {
  const result = plan(["packages/cli/src/service/service-command.ts"]);
  assert.deepEqual(changed(result), ["agentroam"]);
  assert.ok(result.packages.slice(0, -1).every((item) => item.version === "0.2.0-preview.20"));
  assert.deepEqual(buildCommands(result).map(([, args]) => args), [["run", "--cwd", "packages/cli", "build"], ["scripts/pack-package.mjs", "packages/cli", "scripts/audit-cli-tarball.mjs"]]);
});

test("shared Web change builds both runtimes and launcher and reuses cloudflared", () => {
  const expected = [names[0], names[1], "agentroam"];
  assert.deepEqual(changed(plan(["packages/shared/src/console/TerminalPane.tsx"])), expected);
  const result = plan(["packages/webapp/src/main.tsx"]);
  assert.deepEqual(changed(result), [names[0], names[1], "agentroam"]);
  assert.equal(buildCommands(result).filter(([, args]) => args[0] === "scripts/stage-cli-runtime.mjs").length, 2);
  assert.ok(buildCommands(result).every(([, args]) => !args.includes("packages/messaging")));
});

test("installation verification does not invalidate shipped platform packages", () => {
  assert.equal(plan(["scripts/verify-cli-install.mjs"]).noop, true);
  assert.deepEqual(changed(plan(["scripts/verify-cli-install.mjs", "packages/server/next.config.js"])), [names[0], names[1], "agentroam"]);
});

test("mesh tooling does not invalidate unrelated binaries", () => {
  assert.equal(plan(["scripts/e2e-mesh.mjs", "scripts/build-tailscale-platform-package.mjs"]).noop, true);
  assert.deepEqual(changed(plan(["scripts/e2e-mesh.mjs", "packages/server/lib/mesh/mesh-service.mjs"])), [names[0], names[1], "agentroam"]);
});

test("runtime staging changes retain the published cloudflared packages", () => {
  for (const script of ["scripts/stage-cli-runtime.mjs", "scripts/runtime-server-files.mjs"]) {
    const result = plan([script]);
    assert.deepEqual(changed(result), [names[0], names[1], "agentroam"]);
    assert.ok(result.packages.slice(2, 4).every((item) => item.version === "0.2.0-preview.20"));
  }
});

test("Darwin helper change leaves Windows untouched", () => {
  assert.deepEqual(changed(plan(["scripts/build-cli-remote-helper.mjs"])), [names[0], "agentroam"]);
  assert.deepEqual(changed(plan(["packages/capabilities/remote-desktop/native/macos/main.swift"])), [names[0], "agentroam"]);
  assert.deepEqual(changed(plan(["packages/capabilities/remote-desktop/native/windows/capture.cpp"])), [names[1], "agentroam"]);
  assert.deepEqual(changed(plan(["scripts/build-windows-remote-helper.mjs"])), [names[1], "agentroam"]);
});

test("Windows cloudflared metadata only updates Windows and launcher", () => {
  const result = planRelease({ base: "baseline", version: "0.2.0-preview.21", baselinePackages, changes: [{ path: "packages/distribution/cloudflared/win32-x64/manifest.json", before: '{"upstreamVersion":"1"}', after: '{"upstreamVersion":"2"}' }] });
  assert.deepEqual(changed(result), [names[3], "agentroam"]);
});

test("Core invalidates both runtime bundles", () => {
  assert.deepEqual(changed(plan(["packages/core/src/index.ts"])), [names[0], names[1], "agentroam"]);
});

test("native-runtime invalidates both platform runtimes and reuses cloudflared", () => {
  const result = plan(["packages/agents/native-runtime/src/agent-runtime/session/unified-session-service.ts"]);
  assert.deepEqual(changed(result), [names[0], names[1], "agentroam"]);
  const commands = buildCommands(result);
  assert.equal(commands.filter(([, args]) => args[0] === "scripts/stage-cli-runtime.mjs").length, 2);
  // native-runtime is type-checked against core's built declarations, and the
  // standalone server bundle consumes its dist, so ordering is load-bearing.
  const order = commands.map(([, args]) => args.join(" "));
  const index = (value) => order.findIndex((item) => item === value);
  assert.ok(index("run --cwd packages/core build") < index("run --cwd packages/agents/native-runtime build"));
  assert.ok(index("run --cwd packages/agents/native-runtime build") < index("run --cwd packages/server build"));
});

test("cloud sources invalidate both runtimes and build before the server", () => {
  const result = plan(["packages/cloud/src/accounts/interfaces/auth-gateway.mjs"]);
  assert.deepEqual(changed(result), [names[0], names[1], "agentroam"]);
  const order = buildCommands(result).map(([, args]) => args.join(" "));
  const cloud = order.indexOf("run --cwd packages/cloud build");
  assert.ok(order.indexOf("run --cwd packages/agents/native-runtime build") < cloud);
  assert.ok(cloud < order.indexOf("run --cwd packages/server build"));
});

test("computer-use invalidates both platform runtimes and builds before server", () => {
  const result = plan(["packages/capabilities/computer-use/src/interface/computer-tool.ts"]);
  assert.deepEqual(changed(result), ["agentroam-runtime-darwin-arm64", "agentroam-runtime-win32-x64", "agentroam"]);
  const order = buildCommands(result).map(([, args]) => args.join(" "));
  const index = (value) => order.indexOf(value);
  assert.ok(index("run --cwd packages/core build") < index("run --cwd packages/capabilities/computer-use build"));
  assert.ok(index("run --cwd packages/capabilities/computer-use build") < index("run --cwd packages/server build"));
});

test("no source change or only generated release numbers is a no-op", () => {
  const value = planRelease({ base: "baseline", version: "0.2.0-preview.21", baselinePackages, changes: [{ path: "packages/cli/package.json", before: JSON.stringify(baselinePackages.at(-1)), after: JSON.stringify({ ...baselinePackages.at(-1), version: "0.2.0-preview.21" }) }] });
  assert.equal(value.noop, true);
  assert.deepEqual(buildCommands(value), []);
  assert.equal(plan([]).noop, true);
});

test("missing reused package aborts before any source files are written", async () => {
  await assert.rejects(prepareRelease("/nonexistent-worktree", plan(["packages/cli/src/cli.ts"]), { getVersion: async () => null }), /reused package is unavailable/);
});

test("rejects stale candidate and inconsistent baseline pins", () => {
  assert.throws(() => planRelease({ base: "x", version: "0.2.0-preview.19", baselinePackages, changes: [] }), /newer than baseline/);
  const broken = structuredClone(baselinePackages);
  broken.at(-1).optionalDependencies[names[0]] = "0.2.0-preview.18";
  assert.throws(() => planRelease({ base: "x", version: "0.2.0-preview.21", baselinePackages: broken, changes: [] }), /baseline launcher dependency mismatch/);
});

for (const layout of ["flat", "nested"]) {
  test(`Git planner sees unstaged, untracked and deleted source against a ${layout} baseline`, async (t) => {
    const cwd = await mkdtemp(resolve(tmpdir(), "agentroam-incremental-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
    git("init");
    for (let i = 0; i < names.length; i++) {
      const path = layout === "flat" && names[i] !== "agentroam"
        ? "packages/" + names[i].slice("agentroam-".length) : directories[i];
      await mkdir(resolve(cwd, path), { recursive: true });
      await writeFile(resolve(cwd, path, "package.json"), JSON.stringify(baselinePackages[i]));
    }
    await mkdir(resolve(cwd, "packages/cli/src"));
    await writeFile(resolve(cwd, "packages/cli/src/deleted.ts"), "old");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base");
    await rm(resolve(cwd, "packages/cli/src/deleted.ts"));
    await writeFile(resolve(cwd, "packages/cli/src/new.ts"), "new");
    const result = await readReleasePlan(cwd, "HEAD", "0.2.0-preview.21");
    assert.deepEqual(changed(result), ["agentroam"]);
    assert.deepEqual(result.packages.at(-1).reasons.sort(), ["packages/cli/src/deleted.ts", "packages/cli/src/new.ts"]);
    assert.match(result.base, /^[a-f0-9]{40}$/);
  });
}

test("nested capability changes rebuild the runtime but generated distribution files do not", () => {
  for (const directory of ["channels/protocol", "channels/providers", "collaboration", "memory/domain", "memory/providers", "memory/runtime"]) {
    assert.deepEqual(changed(plan([`packages/capabilities/${directory}/src/index.ts`])), [names[0], names[1], "agentroam"]);
  }
  assert.equal(plan([`${directories[0]}/runtime/server.js`, `${directories[2]}/vendor/archive.zip`]).noop, true);
});

test("prepare writes only changed versions and pins actual reused artifacts", async (t) => {
  const cwd = await mkdtemp(resolve(tmpdir(), "agentroam-prepare-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (let i = 0; i < names.length; i++) {
    await mkdir(resolve(cwd, directories[i]), { recursive: true });
    await writeFile(resolve(cwd, directories[i], "package.json"), JSON.stringify(baselinePackages[i]));
    if (i < 4) await writeFile(resolve(cwd, directories[i], "manifest.json"), JSON.stringify({ packageVersion: baselinePackages[i].version }));
  }
  for (const path of ["src/runtime/platform-packages.ts", "bin/node-preflight.mjs", "install/install-agentroam.sh", "install/install-agentroam.ps1", "src/tunnel/public-readiness.ts"]) {
    const file = resolve(cwd, "packages/cli", path);
    await mkdir(resolve(file, ".."), { recursive: true });
    await writeFile(file, 'version = "0.2.0-preview.20"');
  }
  const downloaded = [];
  await prepareRelease(cwd, plan(["packages/cli/src/cli.ts"]), {
    getVersion: async (name, version) => version === "0.2.0-preview.20" ? { version } : null,
    download: async (name, version) => { downloaded.push([name, version]); return Buffer.from(name); },
  });
  const launcher = JSON.parse(await readFile(resolve(cwd, "packages/cli/package.json"), "utf8"));
  assert.equal(launcher.version, "0.2.0-preview.21");
  assert.deepEqual(launcher.optionalDependencies, baselinePackages.at(-1).optionalDependencies);
  assert.equal(downloaded.length, 4);
  const runtime = JSON.parse(await readFile(resolve(cwd, directories[0], "package.json"), "utf8"));
  assert.equal(runtime.version, "0.2.0-preview.20");
  assert.match(await readFile(resolve(cwd, "packages/cli/src/runtime/platform-packages.ts"), "utf8"), /preview\.21/);
});

test("build output is ignored and CA terminal changes rebuild both runtimes", () => {
  assert.equal(plan(["packages/desktop/release/mac-arm64/AgentRoam.app/Contents/MacOS/app"]).noop, true);
  const result = plan(["packages/agents/ca-agent/src/interfaces/tui/legacy/App.tsx"]);
  assert.deepEqual(changed(result), [names[0], names[1], "agentroam"]);
  assert.ok(buildCommands(result).some(([, args]) => args.includes("packages/agents/ca-agent")));
});


test("publication orchestration changes do not invalidate platform binaries", () => {
  assert.equal(plan(["scripts/agentroam-release-lib.mjs", "scripts/incremental-cli-release.mjs", "scripts/audit-cli-tarball.mjs"]).noop, true);
  const before = JSON.stringify({ scripts: { "pack:cli": "full-build", build: "build" } });
  const after = JSON.stringify({ scripts: { "pack:cli": "incremental-build", "plan:cli": "plan", build: "build" } });
  assert.equal(planRelease({ base: "baseline", version: "0.2.0-preview.21", baselinePackages, changes: [{ path: "package.json", before, after }] }).noop, true);
});

test("remote desktop policy and UI changes rebuild both runtimes before the launcher", () => {
  for (const file of ["domain/video/remote-video-policy.ts", "ui/BrowserLivePanel.tsx", "application/remote-video-session.mjs"]) {
    const result = plan(["packages/capabilities/remote-desktop/" + file]);
    assert.deepEqual(changed(result), [names[0], names[1], "agentroam"]);
    const commands = buildCommands(result).map(([, args]) => args.join(" "));
    const remote = commands.indexOf("run --cwd packages/capabilities/remote-desktop build");
    assert.ok(remote >= 0 && remote < commands.indexOf("run --cwd packages/core build"));
  }
});
