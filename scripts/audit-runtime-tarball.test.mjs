import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { runtimePairingStoreEntry, stageRuntimeGateway } from "./runtime-server-files.mjs";

test("staged gateway exposes the published pairing entry and offline browser modules", async t => {
  const target = await mkdtemp(resolve(tmpdir(), "staged-gateway-"));
  t.after(() => rm(target, { recursive: true, force: true }));
  const server = fileURLToPath(new URL("../packages/server", import.meta.url));
  const shared = fileURLToPath(new URL("../packages/shared", import.meta.url));
  await stageRuntimeGateway({ server, shared, target });
  await access(resolve(target, "lib/memory/completion-bridge.mjs"));
  await access(resolve(target, "lib/memory/extraction-profiles.mjs"));
  await access(resolve(target, "lib/memory/local-generation.mjs"));
  await mkdir(resolve(target, "node_modules"));
  const require = createRequire(new URL("../packages/server/package.json", import.meta.url));
  const sqlite = dirname(require.resolve("better-sqlite3/package.json"));
  await symlink(sqlite, resolve(target, "node_modules/better-sqlite3"), "junction");

  const legacy = await import(pathToFileURL(resolve(target, runtimePairingStoreEntry)));
  const pairing = await import(pathToFileURL(resolve(target, "lib/pairing/device-pairing-store.mjs")));
  assert.equal(legacy.DevicePairingStore, pairing.DevicePairingStore);

  const { handlePwaAsset } = await import(pathToFileURL(resolve(target, "lib/pwa/pwa-assets.mjs")));
  for (const [asset, exportedFunction] of [["computer-directory", "rememberComputer"], ["pairing-scan", "decodePairingImage"]]) {
    let status;
    let body;
    const response = { writeHead: value => { status = value; }, end: value => { body = value; } };
    assert.equal(handlePwaAsset({ url: `/pwa/${asset}.js`, method: "GET" }, response), true);
    assert.equal(status, 200);
    assert.match(body.toString(), new RegExp(`function ${exportedFunction}\\b`));
  }
});

for (const retired of [
  "runtime/node_modules/@agent/messaging/dist/index.js",
  "runtime/native/Support.noindex/WeComSendBridge.app/Contents/MacOS/NativeAXBridge",
]) {
  test(`rejects a runtime carrying retired payload ${retired}`, async t => {
    const directory = await mkdtemp(resolve(tmpdir(), "retired-runtime-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = resolve(directory, "package", retired);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "retired payload");
    const tarball = resolve(directory, "runtime.tgz");
    execFileSync("tar", ["-czf", tarball, "-C", directory, "package"]);
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./audit-runtime-tarball.mjs", import.meta.url)), tarball], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /retired messaging runtime artifacts/);
    assert.ok(result.stderr.includes(retired));
  });
}
