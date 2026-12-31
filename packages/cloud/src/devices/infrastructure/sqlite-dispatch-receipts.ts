import type { getDatabase } from "@agent/core";
import type { CloudDispatchReceipts } from "../domain/node-ports";

export function createSqliteCloudDispatchReceipts(db: ReturnType<typeof getDatabase>["db"]): CloudDispatchReceipts {
  db.exec("CREATE TABLE IF NOT EXISTS cloud_node_dispatches (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, session_id TEXT)");
  return {
    read(id) {
      return db.prepare("SELECT fingerprint, session_id AS sessionId FROM cloud_node_dispatches WHERE id=?").get(id) as
        ReturnType<CloudDispatchReceipts["read"]>;
    },
    reserve(id, fingerprint) {
      return db.prepare("INSERT OR IGNORE INTO cloud_node_dispatches VALUES (?, ?, NULL)").run(id, fingerprint).changes > 0;
    },
    saveSession(id, sessionId) {
      db.prepare("UPDATE cloud_node_dispatches SET session_id=? WHERE id=?").run(sessionId, id);
    },
    release(id) {
      db.prepare("DELETE FROM cloud_node_dispatches WHERE id=? AND session_id IS NULL").run(id);
    },
  };
}
