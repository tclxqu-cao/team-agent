import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDatabase } from "@agent/core";
import { describe, expect, it } from "vitest";
import { cloudRelayOrigin, createCloudNodeDirectory } from "@agent/cloud";

const first = { userId: "alice", id: "mac-mini" };
const second = { userId: "alice", id: "macbook" };

function fixture(run: (directory: ReturnType<typeof createCloudNodeDirectory>, advance: (amount: number) => void) => void) {
  const location = mkdtempSync(join(tmpdir(), "agentroam-cloud-directory-"));
  let now = 10_000;
  try { run(createCloudNodeDirectory(location, () => now), amount => { now += amount; }); }
  finally {
    getDatabase(location).close();
    rmSync(location, { recursive: true, force: true });
  }
}

describe("cloud device directory", () => {
  it("limits tunnel origins to the configured relay's installation subdomains", () => {
    const hostname = "d-" + "a".repeat(32);
    const root = "https://connect.example.test";
    expect(cloudRelayOrigin(`https://${hostname}.connect.example.test/web`, root)).toEqual(`https://${hostname}.connect.example.test`);
    expect(cloudRelayOrigin(`https://${hostname}.connect.example.test.other.test`, root)).toBeNull();
    expect(cloudRelayOrigin("https://connect.example.test", root)).toBeNull();
    expect(cloudRelayOrigin("http://127.0.0.1:3000", root)).toBeNull();
  });

  it("keeps the last catalog across heartbeats and only returns it to the device owner", () => fixture((directory) => {
    const catalog = { agents: ["codex"], projects: [{ id: "project", name: "退款" }], sessions: [] };
    directory.update(first, "https://device.example.test", catalog);
    directory.update(first, null, null);
    expect(directory.read(first.userId, first.id)).toMatchObject({ origin: null, catalog });
    expect(directory.read(second.userId, second.id)).toBeNull();
    expect(directory.read("bob", first.id)).toBeNull();
  }));

  it("migrates existing routes and only shares fresh LAN metadata with the owning account", () => {
    const location = mkdtempSync(join(tmpdir(), "agentroam-cloud-directory-migration-"));
    const database = getDatabase(location);
    try {
      database.db.exec(`CREATE TABLE cloud_node_directory (
        device_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, origin TEXT, catalog TEXT, updated_at INTEGER NOT NULL
      )`);
      database.db.prepare("INSERT INTO cloud_node_directory VALUES (?, ?, ?, ?, ?)").run(first.id, first.userId, "https://device.example.test", "{}", 0);
      let now = 0;
      const directory = createCloudNodeDirectory(location, () => now);
      expect(directory.read(first.userId, first.id)).toMatchObject({ origin: "https://device.example.test", catalog: {} });
      expect(directory.readLanRoute(first.userId, first.id)).toBeNull();
      const route = { addresses: ["192.168.1.8"], port: 3001, certificate: "fixture" };
      directory.update(first, null, null, route);
      expect(directory.readLanRoute(first.userId, first.id)).toEqual(route);
      expect(directory.readLanRoute("bob", first.id)).toBeNull();
      now += 45_000;
      expect(directory.readLanRoute(first.userId, first.id)).toBeNull();
    } finally {
      database.close();
      rmSync(location, { recursive: true, force: true });
    }
  });

  it("consumes a dispatch grant only once, on its owner and target device", () => fixture((directory, advance) => {
    const command = { action: "dispatch", projectId: "project", sessionId: "runtime:codex:thread", requestId: "intent-1" };
    const grant = directory.issue(first.userId, first.id, command);
    expect(directory.claim(second, grant)).toBeNull();
    expect(directory.claim({ ...first, userId: "bob" }, grant)).toBeNull();
    expect(directory.claim(first, grant)).toEqual(command);
    expect(directory.claim(first, grant)).toBeNull();
    const expired = directory.issue(first.userId, first.id, command);
    advance(20_001);
    expect(directory.claim(first, expired)).toBeNull();
  }));
});
