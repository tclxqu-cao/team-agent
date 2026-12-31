import { loadRemoteComponent } from "../runtime/remote-component.js";
import { readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolvePlatformRuntime } from "../runtime/platform-packages.js";
import type { PlatformTarget } from "../platform.js";
import { compareAgentRoamVersions } from "../update/update-channel.js";
import { readUpdateState, updatePaths } from "../update/update-state.js";
import { readServiceConfig, resolveServicePaths, writePrivateText, type ServiceConfig } from "./service-files.js";

export async function managedUpgrade(dataDir: string, version: string): Promise<ServiceConfig | null> {
  const config = await readServiceConfig(resolveServicePaths(undefined, dataDir));
  if (!config || config.version !== version || resolve(config.dataDir) !== resolve(dataDir)) return null;
  if (config.resetRemoteAccessOnUpgrade) return config;

  // An older updater installs the new CLI before it knows about this migration.
  const update = await readUpdateState(updatePaths(dataDir).stateFile);
  if (update?.phase === "reconnecting" && update.targetVersion === version && resolve(update.dataDir) === resolve(dataDir)
    && compareAgentRoamVersions(version, update.currentVersion) > 0) return config;
  return null;
}

/** Run under the CLI startup lock, after stopping previous instances and before opening any listener. */
export async function resetUpgradeAuthorization(config: ServiceConfig, target: PlatformTarget) {
  const stampPath = join(updatePaths(config.dataDir).directory, "remote-authorization-reset");
  const stamp = `${config.version}\n${config.installedAt}\n`;
  const previous = await readFile(stampPath, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (previous === stamp) return;

  const { runtimeRoot } = resolvePlatformRuntime(target);
  const serverData = join(config.dataDir, "data");
  await rm(join(serverData, "remote-authorization.json"), { force: true });
  const paired = await stat(join(serverData, ".agentroam-auth", "devices.sqlite")).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (paired?.isFile()) {
    const { DevicePairingStore } = await import(pathToFileURL(join(runtimeRoot, "lib/device-pairing-store.mjs")).href);
    const store = new DevicePairingStore(serverData);
    try { store.revokeAll(); }
    finally { store.close(); }
  }
  if (target === "darwin-arm64") {
    const { MacRemoteHelperApp } = await loadRemoteComponent(runtimeRoot);
    await new MacRemoteHelperApp().revokePermissions();
  }
  await writePrivateText(stampPath, stamp);
}
