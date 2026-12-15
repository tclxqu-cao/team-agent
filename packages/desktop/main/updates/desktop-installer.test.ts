import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installDesktopUpdate, trashOlderLiteApplications } from "./desktop-installer.js";

describe.skipIf(process.platform !== "darwin")("macOS Lite application updates", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  async function fixture() {
    const root = await realpath(await mkdtemp(join(tmpdir(), "agentroam-lite-install-")));
    roots.push(root);
    const system = join(root, "system", "Applications");
    const personal = join(root, "personal", "Applications");
    const trash = join(root, "Trash");
    await Promise.all([system, personal, trash].map(path => mkdir(path, { recursive: true })));
    const trashItem = vi.fn(async (path: string) => rename(path, join(trash, basename(path))));
    const runningExecutables = vi.fn<() => Promise<string[]>>().mockResolvedValue([]);
    const updateRecord = join(root, "pending.json");
    return {
      root, system, personal, trash, trashItem, updateRecord,
      cleanup: { applicationDirectories: [system, personal], updateRecord, trashItem, reportFailure: vi.fn(), runningExecutables },
    };
  }

  async function bundle(directory: string, name: string, version: string, identifier = "com.agentroam.desktop.lite") {
    const path = join(directory, name);
    const contents = join(path, "Contents");
    const executable = join(contents, "MacOS", "AgentRoam Lite");
    await mkdir(join(contents, "MacOS"), { recursive: true });
    await writeFile(executable, "");
    await writeFile(join(contents, "Info.plist"), `<?xml version="1.0"?><plist version="1.0"><dict>
      <key>CFBundleIdentifier</key><string>${identifier}</string>
      <key>CFBundleShortVersionString</key><string>${version}</string>
    </dict></plist>`);
    return { path, executable };
  }

  it("moves only older, inactive Lite apps from either Applications directory to Trash", async () => {
    const { system, personal, cleanup, trashItem, trash } = await fixture();
    const current = await bundle(system, "AgentRoam Lite.app", "0.2.0-preview.52");
    const older = await bundle(personal, "AgentRoam Lite.app", "0.2.0-preview.50");
    const running = await bundle(personal, "AgentRoam Lite 2.app", "0.2.0-preview.51");
    await bundle(personal, "AgentRoam Lite same.app", "0.2.0-preview.52");
    await bundle(personal, "AgentRoam Lite newer.app", "0.2.0-preview.53");
    await bundle(personal, "AgentRoam Lite dev.app", "0.2.0-preview.50", "com.agentroam.desktop.dev");
    await symlink(current.path, join(personal, "AgentRoam Lite alias.app"));
    cleanup.runningExecutables.mockResolvedValue([running.executable]);
    await trashOlderLiteApplications({ ...cleanup, executable: current.executable });
    expect(trashItem).toHaveBeenCalledOnce();
    expect(trashItem).toHaveBeenCalledWith(older.path);
    await expect(readFile(join(trash, "AgentRoam Lite.app", "Contents", "Info.plist"), "utf8")).resolves.toContain("0.2.0-preview.50");
    await expect(readFile(current.executable, "utf8")).resolves.toBe("");
  });

  it("opens the DMG and records the exact previous custom location before quitting Lite", async () => {
    const { root, cleanup, updateRecord, trashItem } = await fixture();
    const previousDirectory = join(root, "previous");
    const old = await bundle(previousDirectory, "Renamed Lite.app", "0.2.0-preview.50");
    const installer = join(root, "AgentRoam-Lite.dmg");
    const openPath = vi.fn(async () => "");
    const quit = vi.fn();
    await chmod(previousDirectory, 0o500);
    try {
      await expect(installDesktopUpdate(installer, "0.2.0-preview.52", {
        platform: "darwin", edition: "desktop-lite", executable: old.executable, liteUpdateRecord: updateRecord, openPath, quit,
      })).resolves.toContain("已打开安装包");
    } finally {
      await chmod(previousDirectory, 0o700);
    }
    expect(openPath).toHaveBeenCalledWith(installer);
    expect(quit).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(updateRecord, "utf8"))).toEqual({
      previousApp: old.path, previousVersion: "0.2.0-preview.50", targetVersion: "0.2.0-preview.52",
    });
    const current = await bundle(join(root, "new"), "Renamed Lite.app", "0.2.0-preview.52");
    await trashOlderLiteApplications({ ...cleanup, executable: current.executable });
    expect(trashItem).toHaveBeenCalledWith(old.path);
    await expect(readFile(updateRecord)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves installed apps alone when an untracked portable copy is launched", async () => {
    const { root, personal, cleanup, trashItem } = await fixture();
    await bundle(personal, "AgentRoam Lite.app", "0.2.0-preview.50");
    const current = await bundle(join(root, "download"), "AgentRoam Lite.app", "0.2.0-preview.52");
    await trashOlderLiteApplications({ ...cleanup, executable: current.executable });
    expect(trashItem).not.toHaveBeenCalled();
  });
});
