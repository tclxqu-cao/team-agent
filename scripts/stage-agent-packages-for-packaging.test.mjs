import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";

const workspaces = {
  core: "core",
  "remote-desktop": "capabilities/remote-desktop",
  "computer-use": "capabilities/computer-use",
  "native-runtime": "agents/native-runtime",
  memory: "capabilities/memory/domain",
  "memory-providers": "capabilities/memory/providers",
  "memory-runtime": "capabilities/memory/runtime",
};

for (const staleKind of ["directory", "symlink"]) {
  test(`stages current packages and removes a stale messaging ${staleKind}`, async t => {
    const root = await mkdtemp(resolve(tmpdir(), "desktop-package-stage-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(resolve(root, "scripts"));
    const script = resolve(root, "scripts/stage-agent-packages-for-packaging.mjs");
    await cp(new URL("./stage-agent-packages-for-packaging.mjs", import.meta.url), script);
    for (const name of Object.keys(workspaces)) {
      const source = resolve(root, "packages", workspaces[name]);
      await mkdir(resolve(source, "dist"), { recursive: true });
      await writeFile(resolve(source, "package.json"), JSON.stringify({ name: `@agent/${name}`, files: ["dist"] }));
      await writeFile(resolve(source, "dist/index.js"), `export const name = ${JSON.stringify(name)};`);
      await writeFile(resolve(source, "dist/index.js.map"), "private sourcemap");
      await writeFile(resolve(source, "source-only.ts"), "not a runtime artifact");
    }
    const ca = resolve(root, "packages/agents/ca-agent");
    await mkdir(resolve(ca, "dist/types"), { recursive: true });
    await writeFile(resolve(ca, "package.json"), JSON.stringify({ name: "ca-agent", files: ["dist/cli.js", "dist/sdk.js", "dist/types"] }));
    await writeFile(resolve(ca, "dist/cli.js"), "export const cli = true;");
    await writeFile(resolve(ca, "dist/sdk.js"), "export const sdk = true;");
    await writeFile(resolve(ca, "dist/types/sdk.d.ts"), "export declare const sdk: true;");
    await writeFile(resolve(ca, "dist/obsolete.d.ts"), "stale declaration");
    const output = resolve(root, "output");
    const scope = resolve(output, "node_modules/@agent");
    await mkdir(scope, { recursive: true });
    const legacy = resolve(root, "legacy-copy");
    await mkdir(legacy);
    await writeFile(resolve(legacy, "keep"), "archived source");
    if (staleKind === "symlink") await symlink(legacy, resolve(scope, "messaging"));
    else await mkdir(resolve(scope, "messaging"));

    execFileSync(process.execPath, [script, "--desktop-root", output], { stdio: "pipe" });

    assert.match(await readFile(resolve(output, "node_modules/ca-agent/dist/sdk.js"), "utf8"), /sdk = true/);
    assert.match(await readFile(resolve(output, "node_modules/ca-agent/dist/types/sdk.d.ts"), "utf8"), /sdk: true/);
    await assert.rejects(lstat(resolve(output, "node_modules/ca-agent/dist/obsolete.d.ts")), { code: "ENOENT" });
    await assert.rejects(lstat(resolve(scope, "messaging")), { code: "ENOENT" });
    assert.equal(await readFile(resolve(legacy, "keep"), "utf8"), "archived source");
    for (const name of Object.keys(workspaces)) {
      assert.equal((await lstat(resolve(scope, name))).isSymbolicLink(), false);
      assert.match(await readFile(resolve(scope, name, "dist/index.js"), "utf8"), new RegExp(name));
      await assert.rejects(lstat(resolve(scope, name, "dist/index.js.map")), { code: "ENOENT" });
      await assert.rejects(lstat(resolve(scope, name, "source-only.ts")), { code: "ENOENT" });
    }
  });
}
