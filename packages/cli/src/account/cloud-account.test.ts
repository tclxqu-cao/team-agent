import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cloudAccountPaths,
  loginCloudAccount,
  logoutCloudAccount,
  normalizeCloudServer,
  readCloudAccount,
} from "./cloud-account.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("cloud account CLI", () => {
  it("accepts HTTPS servers and loopback HTTP only", () => {
    expect(normalizeCloudServer("https://dots.example.com")).toBe("https://dots.example.com");
    expect(normalizeCloudServer("http://127.0.0.1:3000")).toBe("http://127.0.0.1:3000");
    expect(() => normalizeCloudServer("http://dots.example.com")).toThrow("HTTPS");
    expect(() => normalizeCloudServer("https://dots.example.com/path")).toThrow("根地址");
  });

  it("completes PKCE login, stores credentials privately, and logs out", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentroam-cloud-account-"));
    directories.push(directory);
    const exchange = vi.fn(async () => new Response(JSON.stringify({
      accountId: "account-1",
      deviceId: "device-1",
      nodeId: "device-1",
      deviceToken: "t".repeat(43),
    }), { status: 201, headers: { "content-type": "application/json" } }));
    const openBrowser = vi.fn(async (url: string) => {
      const authorize = new URL(url);
      const callback = new URL(authorize.searchParams.get("callback")!);
      callback.searchParams.set("code", "code-1");
      callback.searchParams.set("state", authorize.searchParams.get("state")!);
      await fetch(callback);
    });

    const config = await loginCloudAccount({
      serverUrl: "https://dots.example.com",
      dataDir: directory,
      openBrowser,
      request: exchange as typeof fetch,
      log: () => undefined,
    });
    expect(config).toMatchObject({ accountId: "account-1", deviceId: "device-1", serverUrl: "https://dots.example.com" });
    expect(await readCloudAccount(directory)).toEqual(config);
    expect(exchange).toHaveBeenCalledWith(
      new URL("https://dots.example.com/api/cloud-auth/oauth/exchange"),
      expect.objectContaining({ method: "POST" }),
    );

    const revoke = vi.fn(async () => new Response("{}", { status: 200 }));
    expect(await logoutCloudAccount(directory, revoke as typeof fetch)).toEqual({ localRemoved: true, serverRevoked: true });
    expect(await readCloudAccount(directory)).toBeNull();
    expect(cloudAccountPaths(directory).tokenPath).toContain("cloud/device-token");
  });

  it("opens the invite registration page and returns through the device authorization flow", async () => {
    const directory = mkdtempSync(join(tmpdir(), "agentroam-cloud-register-"));
    directories.push(directory);
    const exchange = vi.fn(async () => new Response(JSON.stringify({
      accountId: "account-2",
      deviceId: "device-2",
      nodeId: "device-2",
      deviceToken: "r".repeat(43),
    }), { status: 201, headers: { "content-type": "application/json" } }));
    const openBrowser = vi.fn(async (url: string) => {
      const register = new URL(url);
      expect(register.pathname).toBe("/register");
      const authorize = new URL(register.searchParams.get("next")!, "https://dots.example.com");
      expect(authorize.pathname).toBe("/auth/device");
      const callback = new URL(authorize.searchParams.get("callback")!);
      callback.searchParams.set("code", "code-2");
      callback.searchParams.set("state", authorize.searchParams.get("state")!);
      await fetch(callback);
    });

    const config = await loginCloudAccount({
      serverUrl: "https://dots.example.com",
      dataDir: directory,
      mode: "register",
      openBrowser,
      request: exchange as typeof fetch,
      log: () => undefined,
    });
    expect(config).toMatchObject({ accountId: "account-2", deviceId: "device-2" });
    expect(openBrowser).toHaveBeenCalledOnce();
  });
});
