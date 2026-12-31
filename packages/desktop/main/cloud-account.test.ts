import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopCloudAccount, normalizeCloudServer } from "./cloud-account.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "agentroam-desktop-cloud-account-"));
  directories.push(root);
  const dataDir = join(root, "data");
  const serviceDataDir = join(dataDir, "data");
  await mkdir(join(dataDir, "cloud"), { recursive: true });
  const configPath = join(root, "service-config.json");
  await writeFile(configPath, JSON.stringify({
    dataDir,
    nodePath: "/usr/local/bin/node",
    cliPath: "/opt/agentroam/bin/agentroam.mjs",
  }));
  return { root, dataDir, serviceDataDir, configPath };
}

describe("desktop cloud account", () => {
  it("accepts HTTPS roots and loopback HTTP only", () => {
    expect(normalizeCloudServer("https://dots.example.com")).toBe("https://dots.example.com");
    expect(normalizeCloudServer("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(normalizeCloudServer("http://[::1]:3000")).toBe("http://[::1]:3000");
    expect(() => normalizeCloudServer("http://dots.example.com")).toThrow("HTTPS");
    expect(() => normalizeCloudServer("https://dots.example.com/path")).toThrow("根地址");
    expect(() => normalizeCloudServer("not a url")).toThrow("格式无效");
  });

  it("returns non-sensitive account state without exposing the device token", async () => {
    const f = await fixture();
    await writeFile(join(f.dataDir, "cloud", "account.json"), JSON.stringify({
      version: 1,
      serverUrl: "https://dots.example.com",
      accountId: "account-1",
      deviceId: "device-1",
      nodeId: "node-1",
      deviceName: "Mac mini",
      platform: "darwin-arm64",
      loggedInAt: "2026-12-04T00:00:00.000Z",
    }));
    await writeFile(join(f.dataDir, "cloud", "device-token"), `${"t".repeat(43)}\n`, { mode: 0o600 });
    const runCli = vi.fn(async () => undefined);
    const account = new DesktopCloudAccount(async () => f.serviceDataDir, {
      configPath: f.configPath,
      runCli,
      request: vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(new Response(null, { status: 401 })),
    });

    const status = await account.status();
    expect(status).toMatchObject({
      loggedIn: true,
      tokenPresent: true,
      serverUrl: "https://dots.example.com",
      deviceName: "Mac mini",
      nodeId: "node-1",
    });
    expect(JSON.stringify(status)).not.toContain("t".repeat(43));
    expect(await account.status()).toMatchObject({
      loggedIn: false, serverUrl: "https://dots.example.com", error: expect.stringContaining("请重新登录"),
    });
    expect(runCli).toHaveBeenCalledWith(
      {
        dataDir: f.dataDir,
        nodePath: "/usr/local/bin/node",
        cliPath: "/opt/agentroam/bin/agentroam.mjs",
      },
      ["account", "status", "--data-dir", f.dataDir],
      20_000,
    );
  });

  it("uses the installed CLI for logout on earlier gateways", async () => {
    const f = await fixture();
    await writeFile(join(f.dataDir, "cloud", "account.json"), JSON.stringify({
      version: 1,
      serverUrl: "https://dots.example.com",
      accountId: "account-1",
      deviceId: "device-1",
      nodeId: "node-1",
      deviceName: "Mac mini",
      platform: "darwin-arm64",
      loggedInAt: "2026-12-04T00:00:00.000Z",
    }));
    await writeFile(join(f.dataDir, "cloud", "device-token"), "t".repeat(43));
    const runCli = vi.fn(async () => undefined);
    const account = new DesktopCloudAccount(async () => f.serviceDataDir, {
      configPath: f.configPath,
      runCli,
    });

    await account.logout();
    expect(runCli).toHaveBeenLastCalledWith(
      expect.any(Object),
      ["account", "logout", "--data-dir", f.dataDir],
      45_000,
    );
  });

  it("fails clearly when the selected service has no installed configuration", async () => {
    const f = await fixture();
    const account = new DesktopCloudAccount(async () => f.serviceDataDir, {
      configPath: join(f.root, "missing.json"),
      runCli: async () => undefined,
    });
    await expect(account.status()).rejects.toThrow("开发模式尚未配置 AgentRoam 后台服务");
  });

  it("uses the selected development gateway's account directory without an installed service", async () => {
    const f = await fixture();
    const cliPath = join(f.root, "agentroam.mjs");
    await writeFile(cliPath, "");
    const resolveDataDir = vi.fn(async () => f.dataDir);
    const runCli = vi.fn(async () => undefined);
    const account = new DesktopCloudAccount(async () => f.serviceDataDir, {
      configPath: join(f.root, "missing.json"),
      runCli,
      devService: { nodePath: "/opt/electron", cliPath, resolveDataDir },
    });

    await expect(account.status()).resolves.toEqual({ serviceConfigured: true, loggedIn: false, tokenPresent: false });
    expect(resolveDataDir).toHaveBeenCalledWith(f.serviceDataDir);
    expect(runCli).toHaveBeenCalledWith(
      { dataDir: f.dataDir, nodePath: "/opt/electron", cliPath, runAsNode: true },
      ["account", "status", "--data-dir", f.dataDir],
      20_000,
    );
  });

  it("rejects a service whose data directory does not match the installed configuration", async () => {
    const f = await fixture();
    const runCli = vi.fn(async () => undefined);
    const account = new DesktopCloudAccount(async () => join(f.root, "other-data"), {
      configPath: f.configPath,
      runCli,
    });

    await expect(account.status()).rejects.toThrow("当前连接的服务与已安装后台配置不一致");
    expect(runCli).not.toHaveBeenCalled();
  });

  it("does not expose CLI output or credentials through IPC errors", async () => {
    const f = await fixture();
    const secret = "sensitive-device-token";
    const account = new DesktopCloudAccount(async () => f.serviceDataDir, {
      configPath: f.configPath,
      runCli: async () => { throw new Error(`command failed: ${secret}`); },
    });

    const error = await account.logout().catch(cause => cause);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("退出云端账号失败，请重试");
    expect((error as Error).message).not.toContain(secret);
  });

  it("does not surface an unsafe server URL from a damaged local account file", async () => {
    const f = await fixture();
    await writeFile(join(f.dataDir, "cloud", "account.json"), JSON.stringify({
      version: 1,
      serverUrl: "http://dots.example.com",
      accountId: "account-1",
      deviceId: "device-1",
      nodeId: "node-1",
      deviceName: "Mac mini",
      platform: "darwin-arm64",
      loggedInAt: "2026-12-04T00:00:00.000Z",
    }));
    await writeFile(join(f.dataDir, "cloud", "device-token"), "t".repeat(43));
    const account = new DesktopCloudAccount(async () => f.serviceDataDir, {
      configPath: f.configPath,
      runCli: async () => undefined,
    });

    const status = await account.status();
    expect(status).toMatchObject({
      loggedIn: false,
      tokenPresent: true,
      error: "本机账号配置损坏，请退出后重新登录",
    });
    expect(status.serverUrl).toBeUndefined();
  });
});
