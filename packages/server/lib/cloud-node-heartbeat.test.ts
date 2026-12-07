import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCloudNodeHeartbeat } from "./cloud-node-heartbeat.mjs";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "agentroam-cloud-heartbeat-"));
  directories.push(root);
  const cloud = join(root, "cloud");
  mkdirSync(cloud, { recursive: true });
  writeFileSync(join(cloud, "account.json"), JSON.stringify({
    version: 1,
    serverUrl: "https://dots.example.com",
    accountId: "account-1",
    nodeId: "device-1",
    capabilities: ["agent-sessions"],
  }));
  writeFileSync(join(cloud, "device-token"), `${"t".repeat(43)}\n`, { mode: 0o600 });
  return root;
}

describe("cloud node heartbeat", () => {
  it("sends the device token only in the authorization header", async () => {
    const root = fixture();
    const request = vi.fn(async () => new Response(JSON.stringify({
      device: { nodeId: "device-1", lastSeenAt: "2026-12-04T10:00:00.000Z" },
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const heartbeat = createCloudNodeHeartbeat({
      dataDir: root,
      request,
      log: { info: vi.fn(), warn: vi.fn() },
    });

    await expect(heartbeat.sync()).resolves.toEqual({
      state: "online",
      lastSeenAt: "2026-12-04T10:00:00.000Z",
    });
    expect(request).toHaveBeenCalledWith(
      new URL("https://dots.example.com/api/cloud-auth/devices/self/heartbeat"),
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ authorization: `Bearer ${"t".repeat(43)}` }),
      }),
    );
    expect(String(request.mock.calls[0]?.[1]?.body)).not.toContain("t".repeat(43));
    expect(heartbeat.snapshot()).toMatchObject({ state: "online" });
  });

  it("fails closed after local logout or server revocation", async () => {
    const root = fixture();
    const request = vi.fn(async () => new Response("{}", { status: 401 }));
    const heartbeat = createCloudNodeHeartbeat({ dataDir: root, request, log: { info: vi.fn(), warn: vi.fn() } });
    await expect(heartbeat.sync()).resolves.toEqual({ state: "unauthorized" });
    rmSync(join(root, "cloud", "device-token"));
    await expect(heartbeat.sync()).resolves.toEqual({ state: "signed-out" });
  });
});
