import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

// Gateway modules used at runtime outside the Next.js bundle.
export const runtimeServerFiles = [
  "ws-server.mjs",
  "lib/memory/gateway-memory.mjs",
  "lib/terminal/terminal-sessions.mjs",
  "lib/file-workspace/gateway-files.mjs",
  "shell-integration.mjs",
  "shell-platform.mjs",
  "lib/ai-hub/ai-hub-relay-client.mjs",
  "lib/browser-live/viewer-frame-flow.mjs",
  "lib/browser-live/viewer-video-flow.mjs",
  "lib/file-workspace/file-preview-service.mjs",
  "lib/file-workspace/markdown-preview.mjs",
  "lib/file-workspace/project-picker-directory.mjs",
  "lib/memory/completion-bridge.mjs",
  "lib/memory/extraction-profiles.mjs",
  "lib/memory/local-generation.mjs",
  "lib/pairing/desktop-discovery.mjs",
  "lib/pairing/device-pairing-store.mjs",
  "lib/pairing/device-pairing-gateway.mjs",
  "lib/pairing/pairing-page.mjs",
  "lib/pairing/service-identity.mjs",
  "lib/pwa/pwa-assets.mjs",
  "lib/pwa/web-app-cache.mjs",
  "lib/todo/todo-completion-worker.mjs",
  "lib/tunnel/tunnel-control.mjs",
  "lib/voice/voice-asr-gateway.mjs",
];

// Published CLI versions load this path directly during service upgrades.
export const runtimePairingStoreEntry = "lib/device-pairing-store.mjs";
export const runtimeMermaidFiles = {
  "mermaid/dist/mermaid.min.js": "lib/file-workspace/mermaid.min.js",
  "mermaid/LICENSE": "lib/file-workspace/mermaid.LICENSE",
};

export async function stageRuntimeGateway({ server, shared, target }) {
  for (const path of runtimeServerFiles) {
    const destination = resolve(target, path);
    await mkdir(dirname(destination), { recursive: true });
    await cp(resolve(server, path), destination);
  }
  const require = createRequire(resolve(server, "package.json"));
  for (const [source, destination] of Object.entries(runtimeMermaidFiles)) {
    await cp(require.resolve(source), resolve(target, destination));
  }
  await writeFile(resolve(target, runtimePairingStoreEntry), 'export { DevicePairingStore } from "./pairing/device-pairing-store.mjs";\n');
  await cp(resolve(server, "public/pwa"), resolve(target, "public/pwa"), { recursive: true });
  for (const asset of ["computer-directory.js", "pairing-scan.js"]) {
    await cp(resolve(shared, "src/browser", asset), resolve(target, "public/pwa", asset));
  }
}

// The node gateway imports these ESM modules directly. UI and native source stay out of the runtime.
export async function stageRemoteDesktop({ remoteDesktop, target }) {
  const { name, version, main, exports: entries } = JSON.parse(await readFile(resolve(remoteDesktop, "package.json"), "utf8"));
  const destination = resolve(target, "node_modules", name);
  const runtimeExports = Object.fromEntries(Object.entries(entries).filter(([key]) => !key.startsWith("./ui/")));
  await mkdir(destination, { recursive: true });
  for (const folder of ["dist", "application", "interfaces", "infrastructure/helpers", "infrastructure/media", "infrastructure/storage"]) {
    const source = resolve(remoteDesktop, folder);
    for (const entry of await readdir(source, { recursive: true, encoding: "utf8" })) {
      if (!/\.m?js$/.test(entry) || /\.test\.m?js$/.test(entry)) continue;
      const output = resolve(destination, folder, entry);
      await mkdir(dirname(output), { recursive: true });
      await cp(resolve(source, entry), output);
    }
  }
  await writeFile(resolve(destination, "package.json"), JSON.stringify({ name, version, type: "module", main, exports: runtimeExports }, null, 2) + "\n");
}
