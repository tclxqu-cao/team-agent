import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SQLiteDatabase } from "../../infrastructure/persistence/sqlite/SQLiteDatabase.js";
import { SQLiteAuthStore } from "../../infrastructure/persistence/access/SQLiteAuthStore.js";
import { hashPassword } from "./password.js";
import { WebAuthService } from "./WebAuthService.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

async function fixture() {
  const base = mkdtempSync(join(tmpdir(), "customer-agent-cloud-auth-"));
  temporaryDirectories.push(base);
  let current = new Date("2026-12-04T00:00:00.000Z");
  const service = new WebAuthService(new SQLiteAuthStore(base), () => current);
  const admin = await service.setup("admin", "correct-horse-123", {
    ip: "127.0.0.1",
    userAgent: "vitest",
    deviceId: "admin-browser",
  });
  return {
    admin,
    service,
    advance(milliseconds: number) {
      current = new Date(current.getTime() + milliseconds);
    },
  };
}

describe("WebAuthService cloud accounts", () => {
  it("accepts CLI base64url installation ids", async () => {
    const f = await fixture();
    const result = f.service.registerDevice(f.admin.user.id, {
      installationId: "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_a",
      name: "Mac mini",
      platform: "darwin-arm64",
      capabilities: ["agent-sessions"],
    });
    expect(result.device.installationId).toBe("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_a");
  });

  it("allows first-admin setup after the legacy local-web principal exists", async () => {
    const directory = mkdtempSync(join(tmpdir(), "customer-agent-cloud-setup-"));
    temporaryDirectories.push(directory);
    const now = new Date("2026-12-04T00:00:00.000Z");
    const store = new SQLiteAuthStore(directory);
    const legacyPassword = await hashPassword("local-random-password");
    store.createUser({
      id: "local-web",
      usernameNormalized: "local",
      usernameDisplay: "local",
      passwordHash: legacyPassword.hash,
      passwordSalt: legacyPassword.salt,
      passwordVersion: legacyPassword.version,
      createdAt: now.toISOString(),
      passwordChangedAt: now.toISOString(),
    });
    const service = new WebAuthService(store, () => now);
    expect(service.needsSetup()).toBe(true);
    await expect(service.setup("admin", "correct-horse-123", {
      ip: "127.0.0.1",
      userAgent: "vitest",
    })).resolves.toMatchObject({ user: { username: "admin" } });
    expect(service.needsSetup()).toBe(false);
  });

  it("keeps the first real account eligible after migrating legacy users", async () => {
    const directory = mkdtempSync(join(tmpdir(), "customer-agent-cloud-migration-"));
    temporaryDirectories.push(directory);
    const store = new SQLiteAuthStore(directory);
    const password = await hashPassword("legacy-test-password");
    const credentials = { passwordHash: password.hash, passwordSalt: password.salt, passwordVersion: password.version };
    for (const [id, name, createdAt] of [
      ["local-web", "local", "2026-12-01T00:00:00.000Z"],
      ["legacy-owner", "owner", "2026-12-02T00:00:00.000Z"],
    ]) {
      store.createUser({ id, usernameNormalized: name, usernameDisplay: name, createdAt, passwordChangedAt: createdAt, ...credentials });
    }
    new SQLiteDatabase(directory).close();
    expect(store.findUserById("legacy-owner")?.isAdmin).toBe(true);
    expect(store.findUserById("local-web")?.isAdmin).toBe(false);
  });

  it("allows only one administrator when two setup requests race", async () => {
    const directory = mkdtempSync(join(tmpdir(), "customer-agent-cloud-setup-"));
    temporaryDirectories.push(directory);
    const store = new SQLiteAuthStore(directory);
    const service = new WebAuthService(store);
    const client = { ip: "127.0.0.1", userAgent: "vitest" };
    const results = await Promise.allSettled([
      service.setup("admin-one", "correct-horse-123", client),
      service.setup("admin-two", "correct-horse-123", client),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results).toContainEqual({ status: "rejected", reason: expect.objectContaining({ code: "SETUP_COMPLETED" }) });
    expect(store.listRealAccounts()).toMatchObject([{ isAdmin: true }]);
  });

  it("registers exactly one account when two requests race for one invite", async () => {
    const f = await fixture();
    const invite = f.service.createInvite(f.admin.user.id);
    const results = await Promise.allSettled([
      f.service.registerWithInvite(invite.code, "guest-one", "correct-horse-123", { ip: "10.0.0.1", userAgent: "vitest" }),
      f.service.registerWithInvite(invite.code, "guest-two", "correct-horse-123", { ip: "10.0.0.2", userAgent: "vitest" }),
    ]);

    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find(result => result.status === "rejected");
    expect(rejected).toMatchObject({ status: "rejected", reason: { code: "INVITE_INVALID", status: 403 } });
  });

  it("rejects an expired invite and a duplicate username without consuming the invite", async () => {
    const f = await fixture();
    const expired = f.service.createInvite(f.admin.user.id, "2026-12-05T00:00:00.000Z");
    f.advance(2 * 24 * 60 * 60 * 1000);
    await expect(f.service.registerWithInvite(expired.code, "late-user", "correct-horse-123", {
      ip: "10.0.0.1",
      userAgent: "vitest",
    })).rejects.toMatchObject({ code: "INVITE_INVALID", status: 403 });

    const available = f.service.createInvite(f.admin.user.id);
    await expect(f.service.registerWithInvite(available.code, "admin", "correct-horse-123", {
      ip: "10.0.0.1",
      userAgent: "vitest",
    })).rejects.toMatchObject({ code: "USERNAME_TAKEN", status: 409 });
    await expect(f.service.registerWithInvite(available.code, "valid-user", "correct-horse-123", {
      ip: "10.0.0.1",
      userAgent: "vitest",
    })).resolves.toMatchObject({ user: { username: "valid-user" } });
  });

  it("allows only the first account to issue invite codes", async () => {
    const f = await fixture();
    const guest = await f.service.registerWithInvite(f.service.createInvite(f.admin.user.id).code, "guest", "correct-horse-123", {
      ip: "10.0.0.1",
      userAgent: "vitest",
    });
    expect(() => f.service.createInvite(guest.user.id)).toThrow(expect.objectContaining({
      code: "FORBIDDEN",
      status: 403,
    }));
  });

  it("reuses an installation record, rotates its token, and enforces account ownership", async () => {
    const f = await fixture();
    const guest = await f.service.registerWithInvite(f.service.createInvite(f.admin.user.id).code, "guest", "correct-horse-123", {
      ip: "10.0.0.1",
      userAgent: "vitest",
    });
    const first = f.service.registerDevice(guest.user.id, {
      installationId: "installation-0001",
      name: "Mac mini",
      platform: "macOS",
      capabilities: ["agent-sessions", "computer-use"],
    });
    const second = f.service.registerDevice(guest.user.id, {
      installationId: "installation-0001",
      name: "Mac mini 2",
      platform: "macOS 26",
      capabilities: ["agent-sessions"],
    });

    expect(second.device.id).toBe(first.device.id);
    expect(second.device.name).toBe("Mac mini 2");
    expect(second.device.capabilities).toEqual(["agent-sessions"]);
    expect(() => f.service.authenticateDevice(first.token)).toThrow();
    expect(f.service.authenticateDevice(second.token)).toMatchObject({ id: first.device.id, userId: guest.user.id });
    expect(f.service.revokeDevice(f.admin.user.id, first.device.id)).toBe(false);
    expect(f.service.revokeDevice(guest.user.id, first.device.id)).toBe(true);
    expect(() => f.service.authenticateDevice(second.token)).toThrow();

    const recovered = f.service.registerDevice(guest.user.id, {
      installationId: "installation-0001",
      name: "Mac mini",
      platform: "macOS 26",
      capabilities: ["agent-sessions", "computer-use"],
    });
    expect(recovered.device.id).toBe(first.device.id);
    expect(recovered.device.revokedAt).toBeNull();
    expect(f.service.authenticateDevice(recovered.token)).toMatchObject({
      id: first.device.id,
      userId: guest.user.id,
    });
  });

  it("blocks active cross-account claims and permits rebinding after revocation", async () => {
    const f = await fixture();
    const guest = await f.service.registerWithInvite(
      f.service.createInvite(f.admin.user.id).code,
      "guest",
      "correct-horse-123",
      { ip: "10.0.0.1", userAgent: "vitest" },
    );
    const guestDevice = f.service.registerDevice(guest.user.id, {
      installationId: "installation-switch-01",
      name: "Shared Mac",
      platform: "macOS",
      capabilities: ["agent-sessions"],
    });
    expect(() => f.service.registerDevice(f.admin.user.id, {
      installationId: "installation-switch-01",
      name: "Shared Mac",
      platform: "macOS",
      capabilities: ["agent-sessions"],
    })).toThrow(expect.objectContaining({ code: "DEVICE_CLAIMED", status: 409 }));

    expect(f.service.revokeDevice(guest.user.id, guestDevice.device.id)).toBe(true);
    const rebound = f.service.registerDevice(f.admin.user.id, {
      installationId: "installation-switch-01",
      name: "Shared Mac",
      platform: "macOS",
      capabilities: ["agent-sessions", "computer-use"],
    });
    expect(rebound.device).toMatchObject({
      id: guestDevice.device.id,
      userId: f.admin.user.id,
      revokedAt: null,
    });
    expect(f.service.authenticateDevice(rebound.token).userId).toBe(f.admin.user.id);
    expect(() => f.service.registerDevice(guest.user.id, {
      installationId: "installation-switch-01",
      name: "Shared Mac",
      platform: "macOS",
      capabilities: ["agent-sessions"],
    })).toThrow(expect.objectContaining({ code: "DEVICE_CLAIMED", status: 409 }));
  });
});
