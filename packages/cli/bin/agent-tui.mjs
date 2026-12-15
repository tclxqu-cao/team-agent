#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";

try {
  const [{ detectPlatform }, { resolvePlatformTui }] = await Promise.all([
    import("../dist/platform.js"),
    import("../dist/runtime/platform-packages.js"),
  ]);
  const entry = resolvePlatformTui(detectPlatform(), createRequire(import.meta.url));
  const child = spawn(process.execPath, [entry, ...process.argv.slice(2)], { stdio: "inherit", windowsHide: true });
  const forwardStop = () => child.kill("SIGTERM");
  process.on("SIGTERM", forwardStop);
  try {
    const [code, signal] = await once(child, "exit");
    process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1);
  } finally {
    process.removeListener("SIGTERM", forwardStop);
  }
} catch (error) {
  console.error(`agent-tui: ${error?.message ?? error}`);
  process.exitCode = 1;
}
