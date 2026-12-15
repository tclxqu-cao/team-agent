import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { compareAgentRoamVersions, parseAgentRoamVersion, type DesktopEdition } from "@agent/core";

const exec = promisify(execFile);
const liteBundleId = "com.agentroam.desktop.lite";

interface InstallerOptions {
  platform: NodeJS.Platform;
  edition: DesktopEdition;
  executable: string;
  liteUpdateRecord?: string;
  openPath(path: string): Promise<string>;
  quit(): void;
}

export async function installDesktopUpdate(path: string, version: string, options: InstallerOptions): Promise<string> {
  if (options.platform === "win32") {
    try {
      await launch(path, ["--updated", "/S", "--force-run"]);
    } catch (error) {
      // Elevation and Windows security prompts belong to the normal installer.
      if ((await options.openPath(path)) !== "") throw error;
      return "已打开安装程序，请按系统提示完成更新";
    }
  } else {
    const bundle = await macAppBundle(options.executable);
    const bundleId = options.edition === "desktop-lite" ? liteBundleId : "com.agentroam.desktop";
    if (!bundle.endsWith(".app") || await bundleProperty(bundle, "CFBundleIdentifier") !== bundleId) {
      throw new Error("无法定位当前 AgentRoam 应用");
    }
    let staging: string;
    try {
      staging = await mkdtemp(join(dirname(bundle), ".agentroam-update-"));
    } catch (error) {
      if (!["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      if ((await options.openPath(path)) !== "") throw error;
      if (options.liteUpdateRecord && !isTemporaryMacApp(bundle)) {
        await recordLiteUpdate(options.liteUpdateRecord, bundle, version).catch(() => undefined);
      }
      // Otherwise the old instance can take focus when the new copy is opened.
      if (options.liteUpdateRecord) options.quit();
      return "已打开安装包，请将新版应用拖入「应用程序」";
    }

    try {
      const volume = join(staging, "volume");
      const replacement = join(staging, "replacement.app");
      const appName = options.edition === "desktop-lite" ? "AgentRoam Lite.app" : "AgentRoam.app";
      await mkdir(volume);
      await exec("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", volume, path]);
      try {
        const source = join(volume, appName);
        if (!(await lstat(source)).isDirectory()) throw new Error("更新包中缺少 AgentRoam 应用");
        await exec("/usr/bin/ditto", [source, replacement]);
        const [identifier, installedVersion] = await Promise.all([
          bundleProperty(replacement, "CFBundleIdentifier"),
          bundleProperty(replacement, "CFBundleShortVersionString"),
        ]);
        if (identifier !== bundleId || installedVersion !== version) throw new Error("更新包的应用标识或版本不匹配");
        await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", replacement]);
      } finally {
        await exec("/usr/bin/hdiutil", ["detach", volume]);
      }
      await launch("/bin/sh", ["-c", REPLACE_APP, "agentroam-update", String(process.pid), bundle, staging]);
    } catch (error) {
      // A failed detach must never make recursive cleanup enter the volume.
      await rm(join(staging, "replacement.app"), { force: true, recursive: true }).catch(() => undefined);
      await rmdir(join(staging, "volume")).catch(() => undefined);
      await rmdir(staging).catch(() => undefined);
      throw error;
    }
  }
  options.quit();
  return "已启动安装，应用将重新打开";
}

interface LiteUpdateRecord { previousApp: string; previousVersion: string; targetVersion: string }

async function macAppBundle(executable: string): Promise<string> {
  return dirname(dirname(dirname(await realpath(executable))));
}

function isTemporaryMacApp(bundle: string): boolean {
  return bundle.startsWith("/Volumes/") || bundle.includes("/AppTranslocation/");
}

async function recordLiteUpdate(path: string, previousApp: string, targetVersion: string): Promise<void> {
  const previousVersion = await bundleProperty(previousApp, "CFBundleShortVersionString");
  const record: LiteUpdateRecord = { previousApp, previousVersion, targetVersion };
  const temporary = `${path}.${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readLiteUpdate(path: string): Promise<LiteUpdateRecord | undefined> {
  try {
    const value = JSON.parse(await readFile(path, "utf8")) as Partial<LiteUpdateRecord> | null;
    if (typeof value?.previousApp !== "string" || !isAbsolute(value.previousApp) || isTemporaryMacApp(value.previousApp)
      || typeof value.previousVersion !== "string" || !parseAgentRoamVersion(value.previousVersion)
      || typeof value.targetVersion !== "string" || !parseAgentRoamVersion(value.targetVersion)
      || compareAgentRoamVersions(value.previousVersion, value.targetVersion) >= 0) return;
    return { previousApp: value.previousApp, previousVersion: value.previousVersion, targetVersion: value.targetVersion };
  } catch { /* A missing or interrupted update record does not block launch. */ }
}

interface LiteCleanupOptions {
  executable: string;
  applicationDirectories: readonly string[];
  updateRecord: string;
  trashItem(path: string): Promise<void>;
  reportFailure(path: string, error: unknown): void;
  runningExecutables?(): Promise<string[]>;
}

export async function trashOlderLiteApplications(options: LiteCleanupOptions): Promise<void> {
  const current = await macAppBundle(options.executable);
  if (isTemporaryMacApp(current)) return;
  const version = await installedLiteVersion(current);
  if (!version) return;
  const update = await readLiteUpdate(options.updateRecord);
  const previous = update && compareAgentRoamVersions(version, update.targetVersion) >= 0 ? update : undefined;
  if (!options.applicationDirectories.includes(dirname(current)) && !previous) return;

  const candidates = new Set<string>();
  for (const directory of options.applicationDirectories) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith("AgentRoam Lite") && entry.name.endsWith(".app")) {
        candidates.add(join(directory, entry.name));
      }
    }
  }
  if (previous) candidates.add(previous.previousApp);
  candidates.delete(current);
  if (!candidates.size) return;
  const processes = await (options.runningExecutables ?? (async () => {
    const { stdout } = await exec("/bin/ps", ["-axww", "-o", "comm="], { timeout: 5_000 });
    return stdout.split("\n").map(line => line.trim());
  }))();
  for (const candidate of candidates) {
    if (processes.some(path => path.startsWith(`${candidate}/`))) continue;
    const candidateVersion = await installedLiteVersion(candidate);
    if (!candidateVersion || compareAgentRoamVersions(candidateVersion, version) >= 0) continue;
    if (candidate === previous?.previousApp && candidateVersion !== previous.previousVersion
      && !options.applicationDirectories.includes(dirname(candidate))) continue;
    try {
      await options.trashItem(candidate);
    } catch (error) {
      options.reportFailure(candidate, error);
      continue;
    }
    if (candidate === previous?.previousApp) {
      const currentRecord = await readLiteUpdate(options.updateRecord);
      if (currentRecord?.previousApp === previous.previousApp && currentRecord.previousVersion === previous.previousVersion
        && currentRecord.targetVersion === previous.targetVersion) {
        await rm(options.updateRecord, { force: true }).catch(() => undefined);
      }
    }
  }
}

async function installedLiteVersion(bundle: string): Promise<string | undefined> {
  try {
    if (!bundle.endsWith(".app") || !((await lstat(bundle)).isDirectory()) || await realpath(bundle) !== bundle
      || await bundleProperty(bundle, "CFBundleIdentifier") !== liteBundleId) return;
    const version = await bundleProperty(bundle, "CFBundleShortVersionString");
    if (parseAgentRoamVersion(version)) return version;
  } catch { /* An uninspectable bundle is left alone. */ }
}

async function bundleProperty(bundle: string, key: string): Promise<string> {
  const { stdout } = await exec("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", join(bundle, "Contents", "Info.plist")]);
  return stdout.trim();
}

function launch(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

// Wait for Electron's normal shutdown before replacing its files. The two
// bundles are staged on the same volume. Restore the original on move or open failure.
const REPLACE_APP = `
old_pid=$1
app=$2
staging=$3
backup="$staging/previous.app"
replacement="$staging/replacement.app"
for attempt in $(/usr/bin/jot 120); do
  kill -0 "$old_pid" 2>/dev/null || break
  /bin/sleep 1
done
if kill -0 "$old_pid" 2>/dev/null; then exit 1; fi
if ! /bin/mv "$app" "$backup"; then
  /usr/bin/open -n "$app"
  exit 1
fi
if ! /bin/mv "$replacement" "$app"; then
  /bin/mv "$backup" "$app" && /usr/bin/open -n "$app"
  exit 1
fi
if ! /usr/bin/open -n "$app"; then
  /bin/mv "$app" "$replacement" && /bin/mv "$backup" "$app" && /usr/bin/open -n "$app"
  exit 1
fi
/bin/rm -rf "$backup"
/bin/rmdir "$staging/volume" "$staging"
`;
