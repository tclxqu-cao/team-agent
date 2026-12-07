import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const directories: string[] = [];

afterEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "customer-agent-cloud-devices-"));
  directories.push(directory);
  vi.stubEnv("AGENT_DATA_DIR", directory);
  vi.stubEnv("AGENT_CLOUD_INTERNAL_TOKEN", "test-cloud-gateway-token");
  const { cloudAuthService } = await import("../../../lib/cloud-auth-service");
  const { GET } = await import("./route");
  const { DELETE } = await import("./[id]/route");
  const admin = await cloudAuthService.setup("admin", "correct-horse-123", { ip: "127.0.0.1", userAgent: "vitest" });
  const guest = await cloudAuthService.registerWithInvite(cloudAuthService.createInvite(admin.user.id).code, "guest", "correct-horse-123", {
    ip: "127.0.0.1",
    userAgent: "vitest",
  });
  return { admin, guest, GET, DELETE, cloudAuthService };
}

function request(userId: string) {
  return new Request("http://gateway.local/api/cloud-devices", {
    headers: {
      "x-agentroam-auth-kind": "account",
      "x-agentroam-user-id": userId,
      "x-agentroam-cloud-gateway": "test-cloud-gateway-token",
    },
  });
}

describe("cloud devices API", () => {
  it("fails closed without the trusted gateway identity", async () => {
    const f = await fixture();
    const response = await f.GET(new Request("http://gateway.local/api/cloud-devices"));
    expect(response.status).toBe(401);
  });

  it("lists only the current account and returns 404 for another account", async () => {
    const f = await fixture();
    const registered = f.cloudAuthService.registerDevice(f.admin.user.id, {
      installationId: "installation-admin-01",
      name: "MacBook",
      platform: "macOS",
      capabilities: ["agent-sessions", "computer-use"],
    });

    const response = await f.GET(request(f.admin.user.id));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      devices: [{
        id: registered.device.id,
        nodeId: registered.device.id,
        name: "MacBook",
        capabilities: ["agent-sessions", "computer-use"],
      }],
    });

    const guestResponse = await f.GET(request(f.guest.user.id));
    expect(await guestResponse.json()).toEqual({ devices: [] });

    const denied = await f.DELETE(request(f.guest.user.id), { params: { id: registered.device.id } });
    expect(denied.status).toBe(404);
    const revoked = await f.DELETE(request(f.admin.user.id), { params: { id: registered.device.id } });
    expect(revoked.status).toBe(200);
    const afterRevoke = await f.GET(request(f.admin.user.id));
    expect(await afterRevoke.json()).toEqual({ devices: [] });
  });
});
