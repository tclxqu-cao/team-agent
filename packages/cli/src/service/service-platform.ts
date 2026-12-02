import { delimiter, dirname, isAbsolute, win32 } from "node:path";
import { MacLaunchAgent } from "./macos-launch-agent.js";
import type { ServiceController } from "./service-controller.js";
import { WindowsTaskService } from "./windows-task-service.js";

export function buildServiceEnvironmentPath(
  nodePath: string,
  pathValue: string | undefined,
  platform: NodeJS.Platform,
): string {
  const separator = platform === "win32" ? ";" : delimiter;
  const nodeDirectory = platform === "win32" ? win32.dirname(nodePath) : dirname(nodePath);
  const absolute = platform === "win32" ? win32.isAbsolute : isAbsolute;
  const required = platform === "darwin" ? ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] : [];
  const entries = [nodeDirectory, ...(pathValue ?? "").split(separator), ...required]
    .map((entry) => entry.trim())
    .filter((entry) => entry && absolute(entry));
  return [...new Set(entries)].join(separator);
}

export function createController(platform: NodeJS.Platform, homeDir?: string): ServiceController {
  if (platform === "darwin") return new MacLaunchAgent({ homeDir });
  if (platform === "win32") return new WindowsTaskService({ homeDir });
  throw Object.assign(new Error(`agentroam service is unavailable on ${platform}; supported platforms are macOS and Windows`), { exitCode: 2 });
}
