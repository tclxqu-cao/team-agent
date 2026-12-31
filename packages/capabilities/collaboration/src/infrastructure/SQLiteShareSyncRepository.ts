import type Database from "better-sqlite3";
import type { ShareCursor, ShareSyncRepository } from "../sharing/ports";

type ShareRow = Omit<ShareCursor, "snapshot" | "sent"> & { snapshot: number; sent: string };

export class SQLiteShareSyncRepository implements ShareSyncRepository {
  constructor(private readonly db: Database.Database) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS discussion_shares(
      room TEXT PRIMARY KEY,scope TEXT NOT NULL,source TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,
      cursor INTEGER NOT NULL,sent TEXT NOT NULL,snapshot INTEGER NOT NULL,UNIQUE(scope,source))`);
  }

  removeSource(scope: string, source: string): void {
    this.db.prepare("DELETE FROM discussion_shares WHERE scope=? AND source=?").run(scope, source);
  }

  register(share: Omit<ShareCursor, "cursor">): void {
    this.db.prepare("INSERT OR IGNORE INTO discussion_shares VALUES(?,?,?,?,?,0,?,?)")
      .run(share.room, share.scope, share.source, share.kind, share.id, JSON.stringify(share.sent), Number(share.snapshot));
  }

  active(): ShareCursor[] {
    const rows = this.db.prepare("SELECT * FROM discussion_shares WHERE snapshot=0").all() as ShareRow[];
    return rows.map(row => ({ ...row, snapshot: !!row.snapshot, sent: JSON.parse(row.sent) }));
  }

  remove(room: string): void {
    this.db.prepare("DELETE FROM discussion_shares WHERE room=?").run(room);
  }

  has(room: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM discussion_shares WHERE room=?").get(room);
  }

  checkpoint(room: string, cursor: number, sent: string[]): void {
    this.db.prepare("UPDATE discussion_shares SET cursor=?,sent=? WHERE room=?")
      .run(cursor, JSON.stringify(sent), room);
  }
}
