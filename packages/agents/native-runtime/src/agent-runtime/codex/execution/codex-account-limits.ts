import { CodexAppServerClient, normalizeCodexEnvironment } from "../transport/codex-app-server-client.js";
import {
  DesktopCodexAppServerLauncher,
  FallbackCodexAppServerLauncher,
  SharedCodexAppServerLauncher,
  StandaloneCodexAppServerLauncher,
} from "../transport/codex-app-server-launcher.js";
import type { RuntimeHealth } from "../../types.js";

/** Borrow the current Codex endpoint without taking ownership of its sessions. */
export async function readCodexAccountRateLimits(runtime: RuntimeHealth): Promise<unknown> {
  const startupTimeoutMs = 4_000;
  const launchOptions = {
    executable: process.env.AGENT_CODEX_BIN?.trim() || "codex",
    environment: normalizeCodexEnvironment(process.env),
    startupTimeoutMs,
  };
  const endpoint = runtime.connectionEndpoint;
  const launcher = endpoint
    ? new FallbackCodexAppServerLauncher(new DesktopCodexAppServerLauncher(async () => ({ webSocketUrl: endpoint })))
    : runtime.connectionMode === "shared"
      ? new FallbackCodexAppServerLauncher(new SharedCodexAppServerLauncher(launchOptions))
      : runtime.connectionMode === "standalone"
        ? new FallbackCodexAppServerLauncher(new StandaloneCodexAppServerLauncher(launchOptions))
        : undefined;
  const client = new CodexAppServerClient({ ...launchOptions, launcher, requestTimeoutMs: 7_000 });
  try {
    return await client.request("account/rateLimits/read", undefined);
  } finally {
    await client.dispose();
  }
}
