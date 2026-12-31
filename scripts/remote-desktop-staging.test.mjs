import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { stageRemoteDesktop } from "./runtime-server-files.mjs";

test("the platform runtime resolves the remote component and signed payload without UI or source files", async t => {
  const tmp = await mkdtemp(join(tmpdir(), "agentroam-remote-stage-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = await realpath(tmp);
  const source = fileURLToPath(new URL("../packages/capabilities/remote-desktop/", import.meta.url));
  const remoteDesktop = join(root, "source");
  const target = join(root, "runtime");
  for (const path of ["package.json", "application", "infrastructure", "interfaces"]) {
    await cp(join(source, path), join(remoteDesktop, path), { recursive: true });
  }
  await mkdir(join(remoteDesktop, "dist"));
  for (const file of ["index.js", "producer.js"]) await writeFile(join(remoteDesktop, "dist", file), "export {};");
  await stageRemoteDesktop({ remoteDesktop, target });
  const runtime = createRequire(join(target, "package.json"));
  const load = path => import(pathToFileURL(runtime.resolve("@agent/remote-desktop/" + path)).href);
  const component = await load("remote-component");
  assert.equal(typeof component.prepareMacRemoteComponent, "function");
  assert.equal(typeof component.MacRemoteHelperApp, "function");
  assert.equal(typeof (await load("authorization-store")).FileAuthorizationStore, "function");
  const mac = await load("infrastructure/helpers/macos-helper-app.mjs");
  const windows = await load("infrastructure/helpers/windows-helper-app.mjs");
  const app = join(target, "native/Support.noindex/AgentRoam Remote Desktop.app");
  await mkdir(app, { recursive: true });
  assert.equal(mac.bundledRemoteAppPath(), app);
  assert.equal(windows.bundledWindowsHelperPath(), join(target, "native/agentroam-remote-desktop.exe"));
  assert.throws(() => runtime.resolve("@agent/remote-desktop/ui/BrowserLivePanel"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  for (const path of ["application/remote-video-session.test.ts", "native/macos/main.swift", "ui/BrowserLivePanel.tsx"]) {
    await assert.rejects(readFile(join(target, "node_modules/@agent/remote-desktop", path)), { code: "ENOENT" });
  }
});
