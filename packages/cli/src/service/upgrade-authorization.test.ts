import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DevicePairingStore } from "../../../server/lib/pairing/device-pairing-store.mjs";
import { resolvePlatformRuntime } from "../runtime/platform-packages.js";
import { updatePaths } from "../update/update-state.js";
import { readServiceConfig, type ServiceConfig } from "./service-files.js";
import type { ServiceController } from "./service-controller.js";
import { managedUpgrade, resetUpgradeAuthorization } from "./upgrade-authorization.js";
import { replaceManagedService } from "./upgrade-service.js";

vi.mock("../runtime/platform-packages.js", () => ({ resolvePlatformRuntime: vi.fn() }));
vi.mock("./service-files.js", async importOriginal => ({ ...await importOriginal<object>(), readServiceConfig: vi.fn() }));

const directories: string[] = [];
afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "agentroam-authorization-upgrade-"));
  directories.push(dataDir);
  const config: ServiceConfig = {
    version: "0.2.0-preview.86", dataDir, installedAt: "2026-12-02T08:00:00.000Z",
    nodePath: process.execPath, cliPath: join(dataDir, "cli86.mjs"), roots: [join(dataDir, "workspace")],
    relay: "auto", port: null, tunnelCommand: null, localOnly: false,
  };
  return { dataDir, config };
}

it("revokes devices, requests and unused QR codes before opening the new service, once per activation", async () => {
  const { dataDir, config } = await fixture();
  const runtimeRoot = join(dataDir, "runtime");
  const serverData = join(dataDir, "data");
  await mkdir(join(runtimeRoot, "lib"), { recursive: true });
  const storeModule = new URL("../../../server/lib/pairing/device-pairing-store.mjs", import.meta.url);
  await writeFile(join(runtimeRoot, "lib/device-pairing-store.mjs"), `export { DevicePairingStore } from ${JSON.stringify(storeModule.href)};\n`);
  vi.mocked(resolvePlatformRuntime).mockReturnValue({ runtimeRoot } as ReturnType<typeof resolvePlatformRuntime>);
  const store = new DevicePairingStore(serverData);
  const old = store.exchangeQr(store.createQr().grant, "old phone");
  store.exchange(store.createCode().code, "waiting phone");
  const unused = store.createQr().grant;
  store.close();
  await writeFile(join(serverData, "remote-authorization.json"), '{"enabled":true}');
  await writeFile(join(serverData, "sessions.db"), "keep sessions");
  await resetUpgradeAuthorization(config, "windows-amd64");
  await expect(readFile(join(serverData, "remote-authorization.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(join(serverData, "sessions.db"), "utf8")).resolves.toBe("keep sessions");
  const next = new DevicePairingStore(serverData);
  try {
    expect(next.authenticate(old.token)).toBeNull();
    expect(next.pending()).toEqual([]);
    expect(() => next.exchangeQr(unused, "unused")).toThrow();
    const pairedAfterUpgrade = next.exchangeQr(next.createQr().grant, "new phone");
    await resetUpgradeAuthorization(config, "windows-amd64");
    expect(next.authenticate(pairedAfterUpgrade.token)).toMatchObject({ name: "new phone" });
  } finally { next.close(); }
});

it("applies the migration when upgrading from the published CLI's older updater", async () => {
  const { dataDir, config } = await fixture();
  vi.mocked(readServiceConfig).mockResolvedValue(config);
  await expect(managedUpgrade(dataDir, config.version)).resolves.toBeNull();
  const paths = updatePaths(dataDir);
  await mkdir(paths.directory);
  await writeFile(paths.stateFile, JSON.stringify({
    schemaVersion: 1, phase: "reconnecting", currentVersion: "0.2.0-preview.85", targetVersion: config.version, dataDir,
  }));
  await expect(managedUpgrade(dataDir, config.version)).resolves.toEqual(config);
  await expect(managedUpgrade(dataDir, "0.2.0-preview.85")).resolves.toBeNull();
});

it("registers the new service to reset access and restores the old CLI if readiness fails", async () => {
  const { dataDir, config } = await fixture();
  const previous = { ...config, version: "0.2.0-preview.85", cliPath: join(dataDir, "cli85.mjs") };
  const install = vi.fn()
    .mockResolvedValueOnce({ state: { status: "starting", version: config.version } })
    .mockResolvedValueOnce({ state: { status: "ready", version: previous.version } });
  const controller = { install, status: vi.fn(async () => null) } as unknown as ServiceController;
  await expect(replaceManagedService(controller, previous, config)).rejects.toThrow("已恢复原服务");
  expect(install.mock.calls).toEqual([[{ ...config, resetRemoteAccessOnUpgrade: true }], [previous]]);
});
