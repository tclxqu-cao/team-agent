import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { updatePaths } from "../update/update-state.js";
import { cleanupOldLaunchers, redirectManagedLauncher } from "./launcher-cleanup.js";
import type { ServiceController } from "./service-controller.js";
import { readServiceConfig, resolveServicePaths, type ServiceConfig } from "./service-files.js";

export class ServiceUpgradeError extends Error {
  constructor(readonly recovered: boolean, cause: unknown) {
    super(recovered ? "新版服务启动失败，已恢复原服务" : "新版服务启动失败，原服务恢复未确认，请查看 AgentRoam 服务日志", { cause });
  }
}

/** Keep the previous registration available until the new runtime is ready. */
export async function replaceManagedService(controller: ServiceController, previous: ServiceConfig, next: ServiceConfig) {
  if (resolve(previous.dataDir) !== resolve(next.dataDir)) throw new Error("The replacement service must use the existing data directory");
  try {
    const installed = await controller.install({ ...next, resetRemoteAccessOnUpgrade: true });
    if (installed.state?.status !== "ready" || installed.state.version !== next.version) {
      throw new Error("The replacement service did not become ready");
    }
    await redirectManagedLauncher(previous, next).catch(() => {});
    return installed;
  } catch (error) {
    const active = await controller.status().catch(() => null);
    const unchanged = active?.running && active.config?.cliPath === previous.cliPath
      && active.config.installedAt === previous.installedAt && active.state?.status === "ready";
    const restored = unchanged ? null : await controller.install(previous).catch(() => null);
    const recovered = unchanged || restored?.state?.status === "ready" && restored.state.version === previous.version;
    if (recovered) await redirectManagedLauncher(next, previous).catch(() => {});
    throw new ServiceUpgradeError(Boolean(recovered), error);
  }
}

/** Leave the old program available to an updater that is still completing its own handoff. */
export async function finishManagedUpgrade(config: ServiceConfig, signal: AbortSignal): Promise<void> {
  const lockFile = updatePaths(config.dataDir).lockFile;
  const owner = await readFile(lockFile, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (owner) {
    const pid = Number(owner.split("\n")[0]);
    const deadline = Date.now() + 10_000;
    while (Number.isSafeInteger(pid) && pid > 1 && Date.now() < deadline) {
      try { process.kill(pid, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
        throw error;
      }
      await delay(100, undefined, { signal });
    }
  }
  signal.throwIfAborted();
  const active = await readServiceConfig(resolveServicePaths());
  if (active?.cliPath === config.cliPath && active.installedAt === config.installedAt) {
    await cleanupOldLaunchers(config, console.log);
  }
}
