import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopUpdateService, desktopPlatform, type DesktopUpdateDependencies } from "./update-service.js";

const directories: string[] = [];
const tag = "desktop-lite-v1.1.0-preview.1";
const fileName = "AgentRoam-Lite-1.1.0-preview.1-arm64.dmg";
const url = `https://github.com/tclxqu-cao/team-agent/releases/download/${tag}/${fileName}`;

async function fixture(download: string | ((init?: RequestInit) => Response | Promise<Response>)) {
  const bytes = "installer";
  const directory = await mkdtemp(resolve(tmpdir(), "agentroam-desktop-update-"));
  directories.push(directory);
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === url) return typeof download === "string" ? new Response(download) : download(init);
    return Response.json([{
      tag_name: tag, draft: false, published_at: "2026-11-26T00:00:00Z",
      assets: [{ name: fileName, state: "uploaded", size: bytes.length, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, browser_download_url: url }],
    }]);
  });
  const activate = vi.fn(async (_path: string, _version: string) => "安装已启动");
  const createService = () => new DesktopUpdateService({
    version: "1.0.0", platform: "darwin", arch: "arm64", edition: "desktop-lite", packaged: true,
    downloadsDirectory: directory, fetch, activate,
  });
  return { service: createService(), createService, activate, directory, fetch };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

describe("DesktopUpdateService contract", () => {
  it("allowlists only native release targets", () => {
    expect(desktopPlatform("darwin", "arm64")).toBe("darwin-arm64");
    expect(desktopPlatform("win32", "x64")).toBe("windows-amd64");
    expect(desktopPlatform("linux", "x64")).toBeNull();
  });

  it("explains how source builds are updated without checking or downloading an installer", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const activate = vi.fn<DesktopUpdateDependencies["activate"]>();
    const service = new DesktopUpdateService({
      version: "1.0.0", platform: "darwin", arch: "arm64", edition: "desktop", packaged: false,
      downloadsDirectory: tmpdir(), fetch, activate,
    });
    service.schedule();
    await expect(service.check()).resolves.toMatchObject({
      phase: "unavailable", message: "开发版从本地源码运行。更新源码并重新构建后即可使用新版本。",
    });
    await expect(service.install()).rejects.toThrow("当前没有可安装的更新");
    expect(fetch).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });

  it("checks metadata without downloading, then hands off the verified Lite package only once", async () => {
    const { service, fetch, activate } = await fixture("installer");
    await expect(service.check()).resolves.toMatchObject({ phase: "available", targetVersion: "1.1.0-preview.1" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(activate).not.toHaveBeenCalled();
    const first = service.install();
    expect(service.install()).toBe(first);
    await expect(first).resolves.toMatchObject({ phase: "complete", message: "安装已启动" });
    expect(activate).toHaveBeenCalledTimes(1);
    const [path, version] = activate.mock.calls[0];
    await expect(readFile(path, "utf8")).resolves.toBe("installer");
    expect(version).toBe("1.1.0-preview.1");
  });

  it("removes a bad download and keeps the old app running", async () => {
    const { service, activate, directory } = await fixture("corrupted");
    await service.check();
    await expect(service.install()).resolves.toMatchObject({ phase: "failed", message: "安装包校验失败" });
    expect(activate).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
  });

  it("automatically resumes a truncated download from the bytes already written", async () => {
    const offsets: Array<string | null> = [];
    const { service, activate } = await fixture(init => {
      const range = new Headers(init?.headers).get("range");
      offsets.push(range);
      return range
        ? new Response("aller", { status: 206, headers: { "content-range": "bytes 4-8/9", "content-length": "5" } })
        : new Response("inst", { headers: { "content-length": "9" } });
    });
    await service.check();
    await expect(service.install()).resolves.toMatchObject({ phase: "complete" });
    expect(offsets).toEqual([null, "bytes=4-"]);
    await expect(readFile(activate.mock.calls[0][0], "utf8")).resolves.toBe("installer");
  });

  it("continues from the on-disk offset after the HTTP socket is disconnected", async () => {
    let initialResponse: ServerResponse | undefined;
    const offsets: Array<string | undefined> = [];
    const server = createServer((request, response) => {
      offsets.push(request.headers.range);
      if (request.headers.range) {
        response.writeHead(206, { "content-range": "bytes 4-8/9", "content-length": "5" }).end("aller");
      } else {
        initialResponse = response;
        response.writeHead(200, { "content-length": "9" }).write("inst");
      }
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Test server did not bind to a local port");
      const { service, directory, activate } = await fixture(init => fetch(`http://127.0.0.1:${address.port}`, init));
      await service.check();
      const pending = service.install();
      await vi.waitFor(async () => {
        const [partial] = await readdir(directory);
        expect(partial).toBeDefined();
        await expect(readFile(resolve(directory, partial), "utf8")).resolves.toBe("inst");
      }, { interval: 10 });
      initialResponse?.destroy();
      await expect(pending).resolves.toMatchObject({ phase: "complete" });
      expect(offsets).toEqual([undefined, "bytes=4-"]);
      await expect(readFile(activate.mock.calls[0][0], "utf8")).resolves.toBe("installer");
    } finally {
      server.closeAllConnections();
      await new Promise<void>(close => server.close(() => close()));
    }
  });

  it("keeps the prefix across retry exhaustion and service restart", async () => {
    let online = false;
    const offsets: Array<string | null> = [];
    const { service, createService, activate, directory } = await fixture(init => {
      const range = new Headers(init?.headers).get("range");
      offsets.push(range);
      if (!range) return new Response("inst", { headers: { "content-length": "9" } });
      if (!online) throw new Error("network disconnected");
      return new Response("aller", { status: 206, headers: { "content-range": "bytes 4-8/9" } });
    });
    await service.check();
    await expect(service.install()).resolves.toMatchObject({ phase: "failed", message: expect.stringContaining("已保留进度") });
    const [partial] = await readdir(directory);
    await expect(readFile(resolve(directory, partial), "utf8")).resolves.toBe("inst");
    expect(activate).not.toHaveBeenCalled();

    online = true;
    const restartedService = createService();
    await restartedService.check();
    await expect(restartedService.install()).resolves.toMatchObject({ phase: "complete" });
    expect(offsets).toEqual([null, "bytes=4-", "bytes=4-", "bytes=4-"]);
  });

  it("replaces the prefix when a server ignores Range and sends a full 200 response", async () => {
    const { service, activate } = await fixture(init => new Headers(init?.headers).has("range")
      ? new Response("installer", { headers: { "content-length": "9" } })
      : new Response("inst", { headers: { "content-length": "9" } }));
    await service.check();
    await expect(service.install()).resolves.toMatchObject({ phase: "complete" });
    await expect(readFile(activate.mock.calls[0][0], "utf8")).resolves.toBe("installer");
  });

  it("rejects a mismatched Content-Range without installing a combined file", async () => {
    const { service, activate, directory } = await fixture(init => new Headers(init?.headers).has("range")
      ? new Response("taller", { status: 206, headers: { "content-range": "bytes 3-8/9" } })
      : new Response("inst", { headers: { "content-length": "9" } }));
    await service.check();
    await expect(service.install()).resolves.toMatchObject({ phase: "failed", message: "安装包续传范围异常" });
    expect(activate).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([]);
  });

  it("refreshes on a second manual check and reports failure without discarding the installer offer", async () => {
    const { service, fetch } = await fixture("installer");
    await service.check();
    fetch.mockResolvedValue(new Response(null, { status: 503 }));
    await expect(service.check()).resolves.toMatchObject({
      phase: "available", targetVersion: "1.1.0-preview.1", message: "检查更新失败，请稍后重试。",
    });
    expect(fetch.mock.calls.length).toBeGreaterThan(1);
  });
});
