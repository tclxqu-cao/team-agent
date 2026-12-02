import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { compareAgentRoamVersions, parseAgentRoamVersion } from "../update/update-channel.js";
import type { ServiceConfig } from "./service-files.js";

const execFileAsync = promisify(execFile);
interface CleanupContext { pathsInUse?: () => Promise<string[]>; homeDir?: string }

async function processPathsInUse(): Promise<string[]> {
  const options = { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 };
  if (process.platform === "win32") {
    const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | ForEach-Object { $_.ExecutablePath; $_.CommandLine }"], options);
    if (!stdout.trim()) throw new Error("Incomplete process paths");
    return [process.cwd(), ...stdout.trim().split(/\r?\n/)];
  }
  const { stdout } = await execFileAsync(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof",
    ["-nP", "-d", "cwd,txt", "-Fn"], options);
  const paths = stdout.split("\n").filter(line => line.startsWith("n/")).map(line => line.slice(1));
  if (!paths.length) throw new Error("Incomplete process paths");
  const { stdout: commands } = await execFileAsync("/bin/ps", ["-axww", "-o", "command="], options);
  return [process.cwd(), ...paths, ...commands.split("\n")];
}

const launcherEntry = "node_modules/agentroam/bin/agentroam.mjs";
const desktopVersionPattern = /^\d+\.\d+\.\d+(?:-preview\.\d+)?-(\d+\.\d+\.\d+(?:-preview\.\d+)?)$/;
const managedLauncherParents = ["launcher", "desktop-cli"];
function contains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !path.startsWith(sep));
}

function references(candidate: string, value: string): boolean {
  if (contains(candidate, value)) return true;
  const normalize = (path: string) => process.platform === "win32" ? path.toLowerCase().replaceAll("\\", "/") : path;
  return normalize(value).includes(normalize(candidate + sep));
}

async function redirectWrapper(candidate: string, config: ServiceConfig, homeDir: string) {
  const windows = process.platform === "win32";
  const wrapper = resolve(homeDir, windows ? ".agentroam/bin/agentroam.cmd" : ".local/bin/agentroam");
  const info = await lstat(wrapper).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return;
  if (info.isSymbolicLink()) {
    if (contains(candidate, await realpath(wrapper))) throw new Error("The CLI launcher still references this installation");
    return;
  }
  if (!info.isFile()) throw new Error("Unexpected CLI launcher type");
  const script = await readFile(wrapper, "utf8");
  if (!references(candidate, script)) return;
  const parts = (windows ? /^@echo off\r?\n"([^"\r\n]+)" "([^"\r\n]+)" %\*\r?\n$/
    : /^#!\/bin\/sh\nexec "([^"\n]+)" "([^"\n]+)" "\$@"\n$/).exec(script);
  if (!parts || resolve(parts[2]) !== resolve(candidate, launcherEntry) || !config.nodePath || [config.nodePath, config.cliPath].some(path => /["\r\n%$\x60]/.test(path))) {
    throw new Error("The CLI launcher still references this installation");
  }
  const replacement = windows
    ? '@echo off\r\n"' + config.nodePath + '" "' + config.cliPath + '" %*\r\n'
    : '#!/bin/sh\nexec "' + config.nodePath + '" "' + config.cliPath + '" "$@"\n';
  const temporary = resolve(dirname(wrapper), ".agentroam-" + randomUUID() + ".tmp");
  try {
    await writeFile(temporary, replacement, { flag: "wx", mode: 0o600 });
    await chmod(temporary, info.mode & 0o777);
    if (await readFile(wrapper, "utf8") !== script) throw new Error("The CLI launcher changed during upgrade");
    await rename(temporary, wrapper);
  } finally { await rm(temporary, { force: true }); }
}

export async function redirectManagedLauncher(from: ServiceConfig, to: ServiceConfig): Promise<void> {
  const dataDir = await realpath(from.dataDir);
  const entry = await realpath(from.cliPath);
  const root = resolve(entry, "../../../..");
  if (managedLauncherParents.some(name => dirname(root) === resolve(dataDir, name)) && entry === resolve(root, launcherEntry)) {
    await redirectWrapper(root, to, homedir());
  }
}

/** Remove only recognized, inactive CLI installations after the replacement service is ready. */
export async function cleanupOldLaunchers(config: ServiceConfig, log: (line: string) => void, context: CleanupContext = {}): Promise<void> {
  try {
    if (!parseAgentRoamVersion(config.version)) return;
    const dataDir = await realpath(config.dataDir);
    const currentEntry = await realpath(config.cliPath);
    const currentRoot = resolve(currentEntry, "../../../..");
    const parents = managedLauncherParents.map(name => resolve(dataDir, name));
    if (!parents.includes(dirname(currentRoot)) || currentEntry !== resolve(currentRoot, launcherEntry)) return;
    const protectedPaths = await Promise.all([...config.roots, config.nodePath, config.codexPath].filter((path): path is string => Boolean(path))
      .map(path => realpath(path).catch(() => resolve(path))));
    for (const parent of parents) {
      const info = await lstat(parent).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!info?.isDirectory()) continue;
      for (const entry of await readdir(parent, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const version = parent.endsWith(sep + "desktop-cli") ? desktopVersionPattern.exec(entry.name)?.[1] : entry.name;
        if (!version || !parseAgentRoamVersion(version) || compareAgentRoamVersions(version, config.version) >= 0) continue;
        const candidate = resolve(parent, entry.name);
        try {
          if (await lstat(candidate + ".lock").then(() => true, () => false)) continue;
          const files = await readdir(candidate);
          if (files.some(file => !["node_modules", "package.json", "package-lock.json"].includes(file))) continue;
          const manifestPath = resolve(candidate, "node_modules/agentroam/package.json");
          if (await realpath(manifestPath) !== manifestPath) continue;
          const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
          if (manifest.name !== "agentroam" || manifest.version !== version) continue;
          await redirectWrapper(candidate, config, context.homeDir ?? homedir());
          if (protectedPaths.some(path => contains(candidate, path))) continue;
          const usedPaths = await (context.pathsInUse ?? processPathsInUse)();
          if (usedPaths.some(path => references(candidate, path))) {
            log("旧版 CLI " + version + " 仍被进程使用，已保留。");
            continue;
          }
          await rm(candidate, { recursive: true });
          log("✓ 已清理旧版 CLI " + version + "，工作区和会话数据已保留");
        } catch { log("旧版 CLI " + version + " 暂未清理。"); }
      }
    }
  } catch { log("旧版 CLI 清理已跳过，新版服务不受影响。"); }
}
