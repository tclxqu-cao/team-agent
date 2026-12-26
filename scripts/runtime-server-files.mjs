import { cp, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

// Gateway modules used at runtime outside the Next.js bundle.
export const runtimeServerFiles = [
  "ws-server.mjs",
  "shell-integration.mjs",
  "shell-platform.mjs",
  "lib/ai-hub/ai-hub-relay-client.mjs",
  "lib/cloud-auth-gateway.mjs",
  "lib/cloud-auth-page.mjs",
  "lib/cloud-browser-access.mjs",
  "lib/cloud-device-router.mjs",
  "lib/cloud-node-directory.mjs",
  "lib/cloud-node-heartbeat.mjs",
  "lib/cloud-workspace-device-bridge.mjs",
  "lib/cloud-workspaces.mjs",
  "lib/browser-live/viewer-frame-flow.mjs",
  "lib/browser-live/viewer-video-flow.mjs",
  "lib/file-workspace/file-preview-service.mjs",
  "lib/file-workspace/markdown-preview.mjs",
  "lib/file-workspace/project-picker-directory.mjs",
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
