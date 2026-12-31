import { createHash, randomBytes } from "node:crypto";
import { getDatabase } from "@agent/core";
import { isCloudNodeGrant } from "../domain/relay-address.mjs";

const initialized = new WeakSet();
const grantKey = grant => createHash("sha256").update(grant).digest("hex");

export function createCloudNodeDirectory(dataDir, now = Date.now) {
  const db = getDatabase(dataDir).db;
  if (!initialized.has(db)) {
    db.transaction(() => {
      db.exec(`
      CREATE TABLE IF NOT EXISTS cloud_node_directory (
        device_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        origin TEXT,
        catalog TEXT,
        updated_at INTEGER NOT NULL,
        lan_route TEXT
      );
      CREATE TABLE IF NOT EXISTS cloud_node_grants (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        command TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS cloud_node_grant_expiry ON cloud_node_grants(expires_at);
      `);
      if (!db.pragma("table_info(cloud_node_directory)").some(column => column.name === "lan_route")) {
        db.exec("ALTER TABLE cloud_node_directory ADD COLUMN lan_route TEXT");
      }
    }).immediate();
    initialized.add(db);
  }

  return {
    update(device, origin, catalog, lanRoute = null) {
      db.prepare(`INSERT INTO cloud_node_directory (device_id, user_id, origin, catalog, updated_at, lan_route)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id) DO UPDATE SET origin=excluded.origin,
          catalog=COALESCE(excluded.catalog, cloud_node_directory.catalog), updated_at=excluded.updated_at, lan_route=excluded.lan_route
        WHERE cloud_node_directory.user_id=excluded.user_id`)
        .run(device.id, device.userId, origin, catalog ? JSON.stringify(catalog) : null, now(), lanRoute ? JSON.stringify(lanRoute) : null);
    },
    readLanRoute(userId, deviceId) {
      const row = db.prepare("SELECT lan_route FROM cloud_node_directory WHERE user_id=? AND device_id=? AND updated_at>?")
        .get(userId, deviceId, now() - 45_000);
      return row?.lan_route ? JSON.parse(row.lan_route) : null;
    },
    removeDevice(userId, deviceId) {
      db.transaction(() => {
        db.prepare("DELETE FROM cloud_node_grants WHERE user_id=? AND device_id=?").run(userId, deviceId);
        db.prepare("DELETE FROM cloud_node_directory WHERE user_id=? AND device_id=?").run(userId, deviceId);
      }).immediate();
    },
    read(userId, deviceId) {
      const row = db.prepare("SELECT origin, catalog, updated_at FROM cloud_node_directory WHERE user_id=? AND device_id=?")
        .get(userId, deviceId);
      return row ? { origin: row.origin, catalog: row.catalog ? JSON.parse(row.catalog) : null, updatedAt: row.updated_at } : null;
    },
    browserActive(userId, sessionId) {
      return Boolean(db.prepare("SELECT 1 FROM auth_sessions WHERE id=? AND user_id=? AND revoked_at IS NULL AND expires_at>?")
        .get(sessionId, userId, new Date(now()).toISOString()));
    },
    revokeBrowser(userId, sessionId) {
      return db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND id=? AND revoked_at IS NULL")
        .run(new Date(now()).toISOString(), userId, sessionId).changes > 0;
    },
    issue(userId, deviceId, command) {
      const issuedAt = now();
      const id = randomBytes(32).toString("base64url");
      db.transaction(() => {
        db.prepare("DELETE FROM cloud_node_grants WHERE expires_at<=?").run(issuedAt);
        const { count } = db.prepare("SELECT count(*) AS count FROM cloud_node_grants WHERE device_id=?").get(deviceId);
        if (count >= 64) throw new Error("目标电脑请求过多");
        db.prepare("INSERT INTO cloud_node_grants VALUES (?, ?, ?, ?, ?)")
          .run(grantKey(id), deviceId, userId, JSON.stringify(command), issuedAt + 20_000);
      }).immediate();
      return id;
    },
    discard(id) {
      db.prepare("DELETE FROM cloud_node_grants WHERE id=?").run(grantKey(id));
    },
    claim(device, id) {
      if (!isCloudNodeGrant(id)) return null;
      const row = db.prepare(`DELETE FROM cloud_node_grants WHERE id=? AND device_id=? AND user_id=? AND expires_at>?
        RETURNING command`).get(grantKey(id), device.id, device.userId, now());
      return row ? JSON.parse(row.command) : null;
    },
  };
}
