import { SQLiteRoomTasks } from "./SQLiteRoomTasks";
import type Database from "better-sqlite3";
import type {
  Agent, Chat, HostMessage, LinkLimits, Member, MemberMessage, Room, RoomSummary, SharedRoomRepository,
} from "../sharing/ports";

const columns = "seq,author,user_id AS userId,text,target,status,reply,created";
const select = "SELECT " + columns + " FROM shared_messages WHERE room=? AND ";

function decode(value: unknown): Room | undefined {
  if (!value) return undefined;
  const row = value as Omit<Room, "agents" | "snapshot" | "locked"> & {
    agents: string; snapshot: number; locked: number;
  };
  return { ...row, agents: JSON.parse(row.agents), snapshot: !!row.snapshot, locked: !!row.locked };
}

export class SQLiteSharedRoomRepository implements SharedRoomRepository {
  readonly tasks: SQLiteRoomTasks;
  constructor(private readonly db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS shared_rooms(
        id TEXT PRIMARY KEY,owner TEXT NOT NULL,node TEXT NOT NULL,source TEXT NOT NULL,
        token TEXT UNIQUE NOT NULL,code TEXT UNIQUE NOT NULL,locked INTEGER NOT NULL,
        title TEXT NOT NULL,agents TEXT NOT NULL,snapshot INTEGER NOT NULL,active INTEGER NOT NULL,updated INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS active_share ON shared_rooms(owner,node,source) WHERE active=1;
      CREATE TABLE IF NOT EXISTS shared_link_limits(
        room TEXT PRIMARY KEY,visible INTEGER NOT NULL,days INTEGER NOT NULL,expires INTEGER NOT NULL,
        capacity INTEGER NOT NULL,used INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS shared_members(
        room TEXT NOT NULL,id TEXT NOT NULL,name TEXT NOT NULL,removed INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(room,id));
      CREATE INDEX IF NOT EXISTS shares_by_member ON shared_members(id,removed);
      CREATE TABLE IF NOT EXISTS shared_messages(
        seq INTEGER PRIMARY KEY AUTOINCREMENT,room TEXT NOT NULL,user_id TEXT NOT NULL,author TEXT NOT NULL,
        mid TEXT NOT NULL,text TEXT NOT NULL,target TEXT NOT NULL,status TEXT NOT NULL,reply INTEGER NOT NULL,
        created INTEGER NOT NULL,UNIQUE(room,user_id,mid));
      CREATE INDEX IF NOT EXISTS shared_timeline ON shared_messages(room,seq);
      CREATE INDEX IF NOT EXISTS shared_jobs ON shared_messages(room,status);
    `);
    this.tasks = new SQLiteRoomTasks(db);
  }

  transaction<T>(work: () => T): T {
    return this.db.transaction(work).immediate();
  }

  limits(room: string): LinkLimits | undefined {
    return this.db.prepare("SELECT * FROM shared_link_limits WHERE room=?").get(room) as LinkLimits | undefined;
  }

  current(owner: string, node: string, source: string): Room | undefined {
    return decode(this.db.prepare("SELECT * FROM shared_rooms WHERE owner=? AND node=? AND source=? AND active=1")
      .get(owner, node, source));
  }

  create(room: Room, ownerName: string, days: number, expires: number, capacity: number): void {
    this.db.prepare("INSERT INTO shared_rooms VALUES(?,?,?,?,?,?,?,?,?,?,1,?)")
      .run(room.id, room.owner, room.node, room.source, room.token, room.code, Number(room.locked),
        room.title, JSON.stringify(room.agents), Number(room.snapshot), room.updated);
    this.db.prepare("INSERT INTO shared_link_limits VALUES(?,1,?,?,?,0)").run(room.id, days, expires, capacity);
    this.db.prepare("INSERT INTO shared_members VALUES(?,?,?,0)").run(room.id, room.owner, ownerName);
  }

  revoke(room: string): void {
    this.db.prepare("UPDATE shared_rooms SET active=0 WHERE id=?").run(room);
  }

  unlist(room: string): void {
    this.db.prepare("UPDATE shared_link_limits SET visible=0 WHERE room=?").run(room);
  }

  rotateCode(room: string, code: string): void {
    this.db.prepare("UPDATE shared_rooms SET code=? WHERE id=?").run(code, room);
    this.db.prepare("UPDATE shared_link_limits SET used=0 WHERE room=?").run(room);
  }

  rotateLink(room: string, token: string, code: string, now: number): void {
    this.db.prepare("UPDATE shared_link_limits SET visible=1,used=0,expires=CASE WHEN days>0 THEN ?+days*86400000 ELSE 0 END WHERE room=?")
      .run(now, room);
    this.db.prepare("UPDATE shared_rooms SET token=?,code=? WHERE id=?").run(token, code, room);
  }

  syncMessages(room: string, messages: HostMessage[], agents: Agent[], now: number): void {
    // Preserve the sequence, reply references and original timestamp as a turn streams.
    // The empty user_id namespace belongs exclusively to the authenticated host.
    const upsert = this.db.prepare(`
      INSERT INTO shared_messages(room,user_id,author,mid,text,target,status,reply,created)
      VALUES(?,'',?,?,?,'','',0,?)
      ON CONFLICT(room,user_id,mid) DO UPDATE SET text=excluded.text
      WHERE shared_messages.text<>excluded.text
    `);
    for (const m of messages) upsert.run(room, m.author, m.id, m.text, now);
    this.db.prepare("UPDATE shared_rooms SET updated=?,agents=? WHERE id=?").run(now, JSON.stringify(agents), room);
  }

  acknowledge(room: string, seq: number, status: "queued" | "failed"): void {
    this.db.prepare("UPDATE shared_messages SET status=? WHERE room=? AND seq=? AND status='approved'")
      .run(status, room, seq);
  }

  incoming(room: string, after: number): Chat[] {
    return this.db.prepare(select + "user_id!='' AND seq>? ORDER BY seq LIMIT 100")
      .all(room, after) as Chat[];
  }

  approvedJobs(room: string): Chat[] {
    return this.db.prepare(select + "status='approved' ORDER BY seq LIMIT 10")
      .all(room) as Chat[];
  }

  list(user: string): RoomSummary[] {
    // Sync heartbeats also change r.updated. Sort by the last published message instead.
    const rows = this.db.prepare(`
      SELECT r.id, r.title, r.snapshot, owner.name AS ownerName,
             (SELECT count(*) FROM shared_members WHERE room=r.id AND removed=0) AS memberCount,
             coalesce(substr(last.text,1,100),'') AS lastText, last.created AS lastAt
      FROM shared_members AS mine
      JOIN shared_rooms AS r ON r.id=mine.room
      JOIN shared_members AS owner ON owner.room=r.id AND owner.id=r.owner
      LEFT JOIN shared_messages AS last ON last.seq=(
        SELECT seq FROM shared_messages WHERE room=r.id ORDER BY seq DESC LIMIT 1
      )
      WHERE mine.id=? AND mine.removed=0 AND r.active=1
      ORDER BY last.created DESC, last.seq DESC, r.id
    `).all(user) as (Omit<RoomSummary, "snapshot"> & { snapshot: number })[];
    return rows.map(row => ({ ...row, snapshot: Boolean(row.snapshot) }));
  }

  byCode(code: string): Pick<Room, "id" | "token"> | undefined {
    return this.db.prepare("SELECT id,token FROM shared_rooms WHERE code=? AND active=1")
      .get(code) as Pick<Room, "id" | "token"> | undefined;
  }

  active(key: string): Room | undefined {
    return decode(this.db.prepare("SELECT * FROM shared_rooms WHERE active=1 AND (token=? OR id=?)").get(key, key));
  }

  membership(room: string, user: string): { removed: number } | undefined {
    return this.db.prepare("SELECT removed FROM shared_members WHERE room=? AND id=?")
      .get(room, user) as { removed: number } | undefined;
  }

  timeline(room: string, after: number): Chat[] {
    return this.db.prepare("SELECT " + columns + " FROM shared_messages WHERE room=? AND seq>? ORDER BY seq LIMIT 100")
      .all(room, after) as Chat[];
  }

  updates(room: string, after: number): Pick<Chat, "seq" | "status">[] {
    return this.db.prepare("SELECT seq,status FROM shared_messages WHERE room=? AND seq<=? AND status!='' ORDER BY seq DESC LIMIT 100")
      .all(room, after) as Pick<Chat, "seq" | "status">[];
  }

  members(room: string): Member[] {
    return this.db.prepare("SELECT id,name FROM shared_members WHERE room=? AND removed=0")
      .all(room) as Member[];
  }

  join(room: string, user: Member): void {
    this.db.prepare("UPDATE shared_link_limits SET used=used+1 WHERE room=?").run(room);
    this.db.prepare("INSERT OR IGNORE INTO shared_members VALUES(?,?,?,0)").run(room, user.id, user.name);
  }

  isMember(room: string, id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM shared_members WHERE room=? AND id=? AND removed=0").get(room, id);
  }

  hasMessage(room: string, seq: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM shared_messages WHERE room=? AND seq=?").get(room, seq);
  }

  append(room: string, message: MemberMessage) {
    const result = this.db.prepare("INSERT OR IGNORE INTO shared_messages VALUES(NULL,?,?,?,?,?,?,?,?,?)")
      .run(room, message.userId, message.author, message.id, message.text, message.target,
        message.status, message.reply, message.created);
    return result.changes ? Number(result.lastInsertRowid) : undefined;
  }

  removeMember(room: string, id: string): void {
    this.db.prepare("UPDATE shared_members SET removed=1 WHERE room=? AND id=?").run(room, id);
  }

  rejectPending(room: string, id: string): void {
    this.db.prepare("UPDATE shared_messages SET status='rejected' WHERE room=? AND user_id=? AND status IN ('waiting','approved')")
      .run(room, id);
  }

  decide(room: string, seq: number, status: "approved" | "rejected"): void {
    this.db.prepare("UPDATE shared_messages SET status=? WHERE room=? AND seq=? AND status='waiting'")
      .run(status, room, seq);
  }
}
