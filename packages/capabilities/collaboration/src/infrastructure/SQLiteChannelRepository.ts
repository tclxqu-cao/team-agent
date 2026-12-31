import type Database from "better-sqlite3";
import type { Delivery } from "@agent/channel-protocol";
import type {
  ChannelRepository, Connection, DeliverySummary, IncomingReference, Link, Outbox,
} from "../bindings/ports";

type OutboxRow = Omit<Outbox, "payload"> & { payload: string };
const decode = (row: OutboxRow): Outbox => ({ ...row, payload: JSON.parse(row.payload) });

export class SQLiteChannelRepository implements ChannelRepository {
  constructor(private readonly db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS channel_accounts(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS channel_links(id TEXT PRIMARY KEY, account TEXT NOT NULL, room TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS channel_by_room ON channel_links(room);
      CREATE TABLE IF NOT EXISTS channel_inbox(id TEXT PRIMARY KEY, link TEXT NOT NULL, remote TEXT NOT NULL, thread TEXT);
      CREATE TABLE IF NOT EXISTS channel_outbox(id TEXT PRIMARY KEY, room TEXT NOT NULL, link TEXT NOT NULL,
        message TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, remote TEXT, due INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS channel_due ON channel_outbox(state,due);
      CREATE INDEX IF NOT EXISTS channel_remote ON channel_outbox(link,remote);
    `);
  }

  get open(): boolean { return this.db.open; }

  transaction<T>(work: () => T): T {
    return this.db.transaction(work)();
  }

  accounts(): Connection[] {
    return (this.db.prepare("SELECT data FROM channel_accounts").all() as { data: string }[]).map(r => JSON.parse(r.data));
  }

  saveAccount(account: Connection): void {
    this.db.prepare("INSERT OR REPLACE INTO channel_accounts VALUES(?,?)").run(account.id, JSON.stringify(account));
  }

  deleteAccount(id: string): void {
    this.db.prepare("DELETE FROM channel_accounts WHERE id=?").run(id);
  }

  links(room?: string): Link[] {
    return (this.db.prepare("SELECT data FROM channel_links WHERE ? IS NULL OR room=?")
      .all(room ?? null, room ?? null) as { data: string }[]).map(r => JSON.parse(r.data));
  }

  put(link: Link): void {
    this.db.prepare("INSERT OR REPLACE INTO channel_links VALUES(?,?,?,?)").run(link.id, link.connection, link.room, JSON.stringify(link));
  }

  removeLink(id: string): void {
    this.db.prepare("DELETE FROM channel_links WHERE id=?").run(id);
    this.db.prepare("DELETE FROM channel_outbox WHERE link=?").run(id);
    this.db.prepare("DELETE FROM channel_inbox WHERE link=?").run(id);
  }

  inbox(id: string): IncomingReference | undefined {
    return this.db.prepare("SELECT * FROM channel_inbox WHERE id=?").get(id) as IncomingReference | undefined;
  }

  recordIncoming(id: string, link: string, remote: string, thread?: string): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO channel_inbox VALUES(?,?,?,?)").run(id, link, remote, thread ?? null).changes > 0;
  }

  enqueue(link: Link, message: string, payload: Delivery): void {
    this.db.prepare("INSERT OR IGNORE INTO channel_outbox VALUES(?,?,?,?,?,'pending',NULL,0)")
      .run(payload.deliveryId, link.room, link.id, message, JSON.stringify(payload));
  }

  deliveries(room: string): DeliverySummary[] {
    return this.db.prepare("SELECT id,link,message,state FROM channel_outbox WHERE room=? ORDER BY rowid DESC LIMIT 100")
      .all(room) as DeliverySummary[];
  }

  hasDelivered(link: string, remote: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM channel_outbox WHERE link=? AND remote=?").get(link, remote);
  }

  markDelivered(link: string, remote: string, deliveryId: string): void {
    this.db.prepare("UPDATE channel_outbox SET state='delivered',remote=? WHERE link=? AND (id=? OR remote=?)")
      .run(remote, link, deliveryId, remote);
  }

  confirmReceipt(account: string, id: string, status: string, remote?: string): { room: string } | undefined {
    return this.db.prepare(`UPDATE channel_outbox SET state=?,remote=COALESCE(?,remote)
        WHERE id=? AND state!='delivered' AND link IN (SELECT id FROM channel_links WHERE account=?) RETURNING room`)
      .get(status, remote ?? null, id, account) as { room: string } | undefined;
  }

  retry(id: string, room: string): void {
    this.db.prepare("UPDATE channel_outbox SET state='pending',due=0 WHERE id=? AND room=? AND state IN ('unknown','failed')")
      .run(id, room);
  }

  dropDelivery(id: string): void {
    this.db.prepare("DELETE FROM channel_outbox WHERE id=?").run(id);
  }

  claim(id: string, state: string, now: number, until: number): boolean {
    return this.db.prepare("UPDATE channel_outbox SET due=? WHERE id=? AND due<=? AND state=?")
      .run(until, id, now, state).changes > 0;
  }

  settle(id: string, status: string, remote: string | undefined, due: number): void {
    this.db.prepare("UPDATE channel_outbox SET state=?,remote=COALESCE(?,remote),due=? WHERE id=? AND state NOT IN ('delivered','failed')")
      .run(status, remote ?? null, due, id);
  }

  reschedulePending(id: string, due: number): void {
    this.db.prepare("UPDATE channel_outbox SET due=? WHERE id=? AND state='pending'").run(due, id);
  }

  markUnknown(id: string, due: number): void {
    this.db.prepare("UPDATE channel_outbox SET state='unknown',due=? WHERE id=? AND state NOT IN ('delivered','failed')")
      .run(due, id);
  }

  pendingIn(room: string, now: number): Outbox[] {
    return (this.db.prepare("SELECT * FROM channel_outbox WHERE room=? AND state='pending' AND due<=? LIMIT 50")
      .all(room, now) as OutboxRow[]).map(decode);
  }

  dueDeliveries(now: number): Outbox[] {
    return (this.db.prepare("SELECT * FROM channel_outbox WHERE state IN ('pending','accepted','unknown') AND due<=? LIMIT 30")
      .all(now) as OutboxRow[]).map(decode);
  }
}
