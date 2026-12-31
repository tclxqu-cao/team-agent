#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { assertNativeTarget, sha256File } from "./native-binary.mjs";
import { MINIMUM_NODE_VERSION } from "../packages/cli/bin/runtime-policy.mjs";
import { validateNativeInventory } from "./runtime-native-files.mjs";
import { runtimeMermaidFiles, runtimePairingStoreEntry, runtimeServerFiles } from "./runtime-server-files.mjs";

if (!process.argv[2]) throw new Error("usage: audit-runtime-tarball.mjs <package.tgz>");

const tarball = resolve(process.argv[2]);
const list = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trim().split("\n");
const retired = list.filter(file => /(?:^|\/)node_modules\/@agent\/messaging(?:\/|$)|(?:^|\/)WeComSendBridge\.app(?:\/|$)/.test(file));
if (retired.length) throw new Error(`retired messaging runtime artifacts:\n${retired.slice(0, 50).join("\n")}`);
const packageJson = JSON.parse(execFileSync("tar", ["-xOf", tarball, "package/package.json"], { encoding: "utf8" }));
const manifest = JSON.parse(execFileSync("tar", ["-xOf", tarball, "package/manifest.json"], { encoding: "utf8" }));
const expected = {
  "darwin-arm64": { name: "agentroam-runtime-darwin-arm64", os: ["darwin"], cpu: ["arm64"], pty: "darwin-arm64" },
  "windows-amd64": { name: "agentroam-runtime-win32-x64", os: ["win32"], cpu: ["x64"], pty: "win32-x64" },
}[manifest.target];

if (!expected) throw new Error(`unexpected runtime target: ${manifest.target}`);
if (packageJson.name !== expected.name) throw new Error(`unexpected runtime package name: ${packageJson.name}`);
if (packageJson.version !== manifest.packageVersion) throw new Error(`runtime package/manifest version mismatch: ${packageJson.version}`);
if (JSON.stringify(packageJson.os) !== JSON.stringify(expected.os) || JSON.stringify(packageJson.cpu) !== JSON.stringify(expected.cpu)) {
  throw new Error(`unexpected runtime platform: ${JSON.stringify({ os: packageJson.os, cpu: packageJson.cpu })}`);
}
if (manifest.schemaVersion !== 2 || manifest.minimumNodeVersion !== MINIMUM_NODE_VERSION) {
  throw new Error(`runtime must require Node.js >=${MINIMUM_NODE_VERSION} with manifest v2`);
}
if (packageJson.engines?.node !== `>=${MINIMUM_NODE_VERSION}`) throw new Error("runtime Node.js engines mismatch");
if (basename(tarball) !== `${packageJson.name}-${packageJson.version}.tgz`) throw new Error("runtime tarball filename mismatch");
// 36 MB：preview.95 起包含最新 WebApp 与 mediabunny 媒体依赖，Windows runtime 压缩后约 33.3 MB；
// 原口 30 MB 是 WebAuthn 人工发布时代的上传窗口约束（preview.9 起已改 access token 发布）。
if (statSync(tarball).size >= 36_000_000) throw new Error(`runtime package exceeds 36 MB release limit: ${statSync(tarball).size}`);

const allowed = ["package/package.json", "package/README.md", "package/manifest.json", "package/runtime/"];
const unexpected = list.filter((file) => !allowed.some((entry) => file === entry || (entry.endsWith("/") && file.startsWith(entry))));
if (unexpected.length) throw new Error(`unexpected runtime files:\n${unexpected.slice(0, 50).join("\n")}`);

for (const required of [
  "package/runtime/package.json",
  "package/runtime/node_modules/ca-agent/dist/terminal.js",
  "package/runtime/node_modules/ca-agent/dist/cli.js",
  "package/runtime/node_modules/ca-agent/dist/host.js",
  "package/runtime/node_modules/ca-agent/dist/sdk.js",
  ...runtimeServerFiles.map(path => `package/runtime/${path}`),
  `package/runtime/${runtimePairingStoreEntry}`,
  ...Object.values(runtimeMermaidFiles).map(path => `package/runtime/${path}`),
  "package/runtime/lib/mesh/mesh-gateway.mjs",
  "package/runtime/lib/mesh/mesh-service.mjs",
  "package/runtime/lib/mesh/headscale-client.mjs",
  "package/runtime/node_modules/jsqr/dist/jsQR.js",
  "package/runtime/public/pwa/manifest.webmanifest",
  "package/runtime/public/pwa/service-worker.js",
  "package/runtime/public/pwa/install.js",
  "package/runtime/public/pwa/pairing-scan.js",
  "package/runtime/public/pwa/computer-directory.js",
  "package/runtime/public/pwa/offline-computers.js",
  "package/runtime/public/pwa/offline.html",
  "package/runtime/public/pwa/icon-192.png",
  "package/runtime/public/pwa/icon-512.png",
  "package/runtime/public/pwa/icon-maskable-512.png",
  "package/runtime/public/pwa/apple-touch-icon.png",
  "package/runtime/node_modules/@agent/remote-desktop/infrastructure/helpers/macos-helper-app.mjs",
  "package/runtime/node_modules/@agent/remote-desktop/infrastructure/helpers/windows-helper-app.mjs",
  "package/runtime/node_modules/@agent/remote-desktop/infrastructure/helpers/component-version.mjs",
  "package/runtime/node_modules/@agent/remote-desktop/package.json",
  "package/runtime/node_modules/@agent/remote-desktop/dist/index.js",
  "package/runtime/node_modules/@agent/remote-desktop/dist/producer.js",
  "package/runtime/node_modules/@agent/remote-desktop/infrastructure/helpers/remote-component.mjs",
  "package/runtime/node_modules/@agent/remote-desktop/interfaces/remote-authorization.mjs",
  "package/runtime/node_modules/@agent/remote-desktop/infrastructure/storage/authorization-store.mjs",
  "package/runtime/.next/BUILD_ID",
  "package/runtime/node_modules/@agent/cloud/package.json",
  "package/runtime/node_modules/@agent/cloud/dist/index.js",
  "package/runtime/node_modules/node-pty/package.json",
  "package/runtime/node_modules/better-sqlite3/package.json",
]) {
  if (!list.includes(required)) throw new Error(`missing runtime file: ${required}`);
}

if (manifest.target === 'darwin-arm64') {
  const payload = 'package/runtime/native/Support.noindex/AgentRoam Remote Desktop.app';
  if (!list.includes(`${payload}/Contents/Resources/agentroam-component.json`)) throw new Error('missing remote helper version metadata');
  if (list.some(path => path.startsWith('package/runtime/native/AgentRoam Remote Desktop.app/'))) throw new Error('remote helper payload must be inside Support.noindex');
}

if (manifest.target === "windows-amd64") {
  for (const required of ["agentroam-remote-desktop.exe", "agentroam-remote-unlock.exe", "remote-helper-NOTICES.txt", "agentroam-remote-component.json"]) {
    if (!list.includes(`package/runtime/native/${required}`)) throw new Error(`missing Windows helper artifact: ${required}`);
  }
  const entry = 'package/runtime/native/';
  const component = JSON.parse(execFileSync('tar', ['-xOf', tarball, entry + 'agentroam-remote-component.json'], { encoding: 'utf8' }));
  if (component.component !== 'agentroam-remote-desktop' || component.version !== packageJson.version) throw new Error('Windows remote helper metadata version mismatch');
  for (const name of ['agentroam-remote-desktop.exe', 'remote-helper-NOTICES.txt']) {
    const bytes = execFileSync('tar', ['-xOf', tarball, entry + name], { maxBuffer: 16 * 1024 * 1024 });
    if (createHash('sha256').update(bytes).digest('hex') !== component.files?.[name]) throw new Error(`Windows remote helper metadata hash mismatch: ${name}`);
  }
}

const platformLeaks = list.filter((file) => {
  if (file.startsWith("package/runtime/node_modules/@next/swc-")) return true;
  const sqlite = file.match(/^package\/runtime\/node_modules\/better-sqlite3\/prebuilds\/([^/]+\.node)$/);
  if (sqlite && sqlite[1] !== `${expected.pty}.node`) return true;
  const match = file.match(/^package\/runtime\/node_modules\/node-pty\/prebuilds\/([^/]+)\//);
  return Boolean(match && match[1] !== expected.pty);
});
if (platformLeaks.length) throw new Error(`unexpected cross-platform runtime files:\n${platformLeaks.slice(0, 50).join("\n")}`);

const nativeEntries = Object.entries(manifest.nativeFiles || {});
validateNativeInventory(manifest, list);

const auditDir = mkdtempSync(join(tmpdir(), "agentroam-runtime-audit-"));
try {
  const archiveEntries = nativeEntries.map(([path]) => `package/runtime/${path}`);
  execFileSync("tar", ["-xzf", tarball, "-C", auditDir, ...archiveEntries]);
  for (const [path, expectedHash] of nativeEntries) {
    const extracted = join(auditDir, "package/runtime", path);
    const actualHash = await sha256File(extracted);
    if (actualHash !== expectedHash) throw new Error(`native file hash mismatch: ${path}`);
    await assertNativeTarget(extracted, manifest.target);
  }
} finally {
  rmSync(auditDir, { recursive: true, force: true });
}

console.log(`runtime tarball audit passed: ${packageJson.name}@${packageJson.version}, ${list.length} entries`);
