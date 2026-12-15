import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { artifactApplicationCommand, artifactApplicationPicker, artifactOpenChoices, openArtifactInDefaultApp } from "./artifact-open-with";

describe("opening an artifact with a selected application", () => {
  it("offers browser selection only for native browser formats", () => {
    expect(artifactOpenChoices(true).map(item => item.choice)).toEqual(["default", "browser", "application"]);
    expect(artifactOpenChoices(false).map(item => item.choice)).toEqual(["default", "application"]);
  });

  it("passes the selected browser and the sandboxed URL as separate arguments", () => {
    const url = "http://127.0.0.1:1234/ticket/图表.html";
    expect(artifactApplicationPicker(true, "darwin").filters).toEqual([{ name: "应用程序", extensions: ["app"] }]);
    expect(artifactApplicationCommand("/Applications/Google Chrome.app", url, "darwin")).toEqual({
      command: "/usr/bin/open", args: ["-a", "/Applications/Google Chrome.app", url],
    });
  });

  it("opens the original file in the selected app and requires a valid application path", () => {
    expect(artifactApplicationCommand("C:\\Program Files\\Editor.exe", "C:\\Work\\file.docx", "win32")).toEqual({
      command: "C:\\Program Files\\Editor.exe", args: ["C:\\Work\\file.docx"],
    });
    expect(artifactApplicationCommand("/usr/share/applications/org.gnome.TextEditor.desktop", "/work/file.txt", "linux")).toEqual({
      command: "gio", args: ["launch", "/usr/share/applications/org.gnome.TextEditor.desktop", "/work/file.txt"],
    });
    expect(() => artifactApplicationCommand("browser.app", "/work/file.pdf", "darwin")).toThrow("请选择有效的应用程序");
  });
});

describe("opening an XMind artifact with the system association", () => {
  it("opens a local .xmind file and leaves unrelated or redirected file types to other actions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agentroam-xmind-"));
    try {
      const file = join(directory, "审核交接.XMIND");
      const otherFile = join(directory, "other.txt");
      const redirectedFile = join(directory, "redirected.xmind");
      await writeFile(file, "");
      await writeFile(otherFile, "");
      await symlink(otherFile, redirectedFile, "file");
      const openPath = vi.fn().mockResolvedValue("");

      await openArtifactInDefaultApp(file, openPath);
      expect(openPath).toHaveBeenCalledWith(await realpath(file));
      await expect(openArtifactInDefaultApp(otherFile, openPath)).rejects.toThrow("该文件类型不支持直接打开");
      await expect(openArtifactInDefaultApp(redirectedFile, openPath)).rejects.toThrow("该文件类型不支持直接打开");
      expect(openPath).toHaveBeenCalledTimes(1);

      openPath.mockResolvedValueOnce("no associated application");
      await expect(openArtifactInDefaultApp(file, openPath)).rejects.toThrow("no associated application");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
