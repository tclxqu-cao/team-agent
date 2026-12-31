import type Database from "better-sqlite3";
import type { Member } from "../sharing/ports";
import type { SharedTask, TaskEvent, TaskRepository } from "../sharing/tasks";

type Row = { payload: string; version: number };
const decode = (row:Row):SharedTask => ({ ...JSON.parse(row.payload), version:row.version });

export class SQLiteRoomTasks implements TaskRepository {
  constructor(private readonly db: Database.Database) {
    db.transaction(() => {
      const installed = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shared_tasks'").get();
      db.exec(`
        CREATE TABLE IF NOT EXISTS shared_tasks(
          room TEXT NOT NULL REFERENCES shared_rooms(id), seq INTEGER NOT NULL REFERENCES shared_messages(seq),
          initiator TEXT NOT NULL, target TEXT NOT NULL, status TEXT NOT NULL,
          version INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(room,seq));
        CREATE INDEX IF NOT EXISTS shared_task_changes ON shared_tasks(room,version);
        CREATE INDEX IF NOT EXISTS shared_task_tracking ON shared_tasks(room,seq)
          WHERE status IN ('queued','running','input') AND substr(target,1,2)='a:';
        CREATE TABLE IF NOT EXISTS shared_task_events(
          id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, seq INTEGER NOT NULL,
          actor TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL, created INTEGER NOT NULL,
          FOREIGN KEY(room,seq) REFERENCES shared_tasks(room,seq));
        CREATE INDEX IF NOT EXISTS shared_task_history ON shared_task_events(room,seq,id);
      `);
      if (!installed) this.importRequests();
    }).immediate();
  }

  // Import only explicit agent requests. A current status is not evidence of past transition times.
  private importRequests() {
    const now = Date.now();
    this.db.prepare(`INSERT INTO shared_tasks(room,seq,initiator,target,status,version,payload)
      SELECT m.room,m.seq,m.user_id,m.target,m.status,0,json_object(
        'seq',m.seq,'reply',m.reply,'created',m.created,'updated',?,
        'from',m.user_id,'author',m.author,'target',m.target,
        'executor',COALESCE((SELECT json_extract(a.value,'$.name') FROM json_each(r.agents) a
          WHERE json_extract(a.value,'$.id')=substr(m.target,3) LIMIT 1),'Agent'),
        'title',substr(m.text,1,120),'status',m.status,'summary','历史请求，仅保留当时的派发状态')
      FROM shared_messages m JOIN shared_rooms r ON r.id=m.room
      WHERE m.user_id!='' AND m.target LIKE 'a:%' AND r.active=1 AND r.snapshot=0
        AND m.status IN ('waiting','approved','queued','failed','rejected')`).run(now);
    this.db.prepare(`INSERT INTO shared_task_events(room,seq,actor,name,status,note,created)
      SELECT room,seq,'','系统',status,json_extract(payload,'$.summary'),? FROM shared_tasks ORDER BY seq`).run(now);
    this.db.exec(`UPDATE shared_tasks SET version=(SELECT MAX(id) FROM shared_task_events e
      WHERE e.room=shared_tasks.room AND e.seq=shared_tasks.seq)`);
  }

  latest(room:string) {
    return this.db.prepare("SELECT COALESCE(MAX(version),0) FROM shared_tasks WHERE room=?").pluck().get(room) as number;
  }
  changes(room:string, after:number) {
    const rows = this.db.prepare("SELECT payload,version FROM shared_tasks WHERE room=? AND version>? ORDER BY version LIMIT 100")
      .all(room,after) as Row[];
    return rows.map(decode);
  }
  get(room:string, seq:number) {
    const row = this.db.prepare("SELECT payload,version FROM shared_tasks WHERE room=? AND seq=?").get(room,seq) as Row | undefined;
    return row && decode(row);
  }
  events(room:string, seq:number, before:number) {
    return this.db.prepare(`SELECT id,seq,actor,name,status,note,created FROM shared_task_events
      WHERE room=? AND seq=? AND id<? ORDER BY id DESC LIMIT 100`).all(room,seq,before) as TaskEvent[];
  }
  tracking(room:string, after:number) {
    return this.db.prepare(`SELECT seq FROM shared_tasks WHERE room=? AND seq>?
      AND status IN ('queued','running','input') AND substr(target,1,2)='a:' ORDER BY seq LIMIT 12`)
      .pluck().all(room,after) as number[];
  }
  pendingFor(room:string, member:string) {
    const rows = this.db.prepare(`SELECT payload,version FROM shared_tasks WHERE room=? AND (
      (initiator=? AND status IN ('waiting','approved')) OR (target=? AND status IN ('pending','running','choice')))`)
      .all(room,member,"m:"+member) as Row[];
    return rows.map(decode);
  }
  published(room:string, mid:string) {
    return this.db.prepare("SELECT seq,text FROM shared_messages WHERE room=? AND user_id='' AND mid=?")
      .get(room,mid) as {seq:number;text:string} | undefined;
  }
  record(room:string, task:SharedTask, actor:Member) {
    const updated = Date.now();
    const { version, ...data } = task;
    const payload = JSON.stringify({ ...data, updated });
    if (!version) {
      this.db.prepare(`INSERT INTO shared_tasks(room,seq,initiator,target,status,version,payload)
        VALUES(?,?,?,?,?,0,?)`).run(room,task.seq,task.from,task.target,task.status,payload);
    }
    const event = this.db.prepare(`INSERT INTO shared_task_events(room,seq,actor,name,status,note,created)
      VALUES(?,?,?,?,?,?,?)`).run(room,task.seq,actor.id,actor.name,task.status,task.summary,updated);
    const result = this.db.prepare(`UPDATE shared_tasks SET status=?,version=?,payload=?
      WHERE room=? AND seq=? AND version=?`).run(task.status,event.lastInsertRowid,payload,room,task.seq,version);
    if (!result.changes) throw Object.assign(new Error("任务版本已变更"),{status:409});
  }
}
