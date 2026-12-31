import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { AgentEvent, ISessionStore, Message, Session, SessionSummary } from "@agent/core";

type SessionRow = {
  id: string; title: string; project_id: string | null; parent_id: string | null;
  status: Session["status"]; created: string; updated: string; metadata: string;
};
type MessageRow = {
  role: Message["role"]; content: string; tool_calls: string; tool_call_id: string | null;
  name: string | null; is_error: number; presentation: string | null;
};

export class CaSessionStore implements ISessionStore {
  readonly db: Database.Database;

  constructor(directory: string) {
    const data = join(directory, ".agent-data");
    mkdirSync(data, { recursive: true, mode: 0o700 });
    const file = join(data, "agent.db");
    this.db = new Database(file, { timeout: 5000 });
    if (process.platform !== "win32") chmodSync(file, 0o600);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, project_id TEXT,
        parent_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
        status TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL, metadata TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL, content TEXT NOT NULL, tool_calls TEXT NOT NULL,
        tool_call_id TEXT, name TEXT, is_error INTEGER NOT NULL, presentation TEXT, timestamp INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        type TEXT NOT NULL, data TEXT NOT NULL, timestamp INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ca_messages_by_session ON messages(session_id, id);
      CREATE INDEX IF NOT EXISTS ca_events_by_session ON events(session_id, id);
      CREATE INDEX IF NOT EXISTS ca_sessions_by_recency ON sessions(updated DESC);
    `);
  }

  private summary(row: SessionRow): SessionSummary {
    return {
      id: row.id, title: row.title, projectId: row.project_id ?? "", parentSessionId: row.parent_id ?? undefined,
      status: row.status, created: row.created, updated: row.updated, metadata: JSON.parse(row.metadata),
    };
  }

  private getRow(id: string): SessionRow | undefined {
    return this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | undefined;
  }

  private detail(row: SessionRow): Session {
    const raw = this.db.prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY id").all(row.id) as MessageRow[];
    const events = this.db.prepare("SELECT data FROM events WHERE session_id = ? ORDER BY id").all(row.id) as { data: string }[];
    return {
      ...this.summary(row),
      messages: raw.map(item => ({
        role: item.role, content: item.content, toolCalls: JSON.parse(item.tool_calls),
        toolCallId: item.tool_call_id ?? undefined, name: item.name ?? undefined,
        isError: Boolean(item.is_error), presentation: item.presentation ? JSON.parse(item.presentation) : undefined,
      })),
      events: events.map(item => JSON.parse(item.data) as AgentEvent),
    };
  }

  async create(session: Session): Promise<Session> {
    return this.db.transaction(() => {
      this.db.prepare("INSERT INTO sessions (id,title,project_id,parent_id,status,created,updated,metadata) VALUES (?,?,?,?,?,?,?,?)")
        .run(session.id, session.title, session.projectId || null, session.parentSessionId ?? null,
          session.status, session.created, session.updated, JSON.stringify(session.metadata));
      for (const message of session.messages) this.insertMessage(session.id, message);
      for (const event of session.events) this.insertEvent(session.id, event);
      return session;
    })();
  }

  async get(id: string): Promise<Session | null> {
    const row = this.getRow(id);
    return row ? this.detail(row) : null;
  }

  async getSummary(id: string): Promise<SessionSummary | null> {
    const row = this.getRow(id);
    return row ? this.summary(row) : null;
  }

  async update(id: string, update: Partial<Session>): Promise<Session> {
    return this.db.transaction(() => {
      const row = this.getRow(id);
      if (!row) throw new Error("CA session does not exist");
      const next = { ...this.summary(row), ...update, updated: update.updated ?? new Date().toISOString() };
      this.db.prepare("UPDATE sessions SET title=?, project_id=?, parent_id=?, status=?, updated=?, metadata=? WHERE id=?")
        .run(next.title, next.projectId || null, next.parentSessionId ?? null, next.status, next.updated, JSON.stringify(next.metadata), id);
      if (update.messages) this.writeMessages(id, update.messages);
      if (update.events) {
        this.db.prepare("DELETE FROM events WHERE session_id = ?").run(id);
        for (const event of update.events) this.insertEvent(id, event);
      }
      return this.detail(this.getRow(id)!);
    })();
  }

  async delete(id: string): Promise<void> {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  private rows(projectId?: string): SessionRow[] {
    return (projectId
      ? this.db.prepare("SELECT * FROM sessions WHERE project_id = ? ORDER BY updated DESC").all(projectId)
      : this.db.prepare("SELECT * FROM sessions ORDER BY updated DESC").all()) as SessionRow[];
  }

  async list(projectId?: string): Promise<Session[]> {
    return this.rows(projectId).map(row => this.detail(row));
  }

  async listSummaries(projectId?: string): Promise<SessionSummary[]> {
    return this.rows(projectId).map(row => this.summary(row));
  }

  async listChildren(parentId: string): Promise<Session[]> {
    const rows = this.db.prepare("SELECT * FROM sessions WHERE parent_id = ? ORDER BY updated DESC").all(parentId) as SessionRow[];
    return rows.map(row => this.detail(row));
  }

  async addMessage(id: string, message: Message): Promise<void> {
    this.insertMessage(id, message);
  }

  async addEvent(id: string, event: AgentEvent): Promise<void> {
    this.insertEvent(id, event);
  }

  private insertMessage(id: string, message: Message) {
    this.db.prepare("INSERT INTO messages (session_id,role,content,tool_calls,tool_call_id,name,is_error,presentation,timestamp) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(id, message.role, message.content, JSON.stringify(message.toolCalls ?? []), message.toolCallId ?? null,
        message.name ?? null, message.isError ? 1 : 0, message.presentation ? JSON.stringify(message.presentation) : null, Date.now());
  }

  private insertEvent(id: string, event: AgentEvent) {
    this.db.prepare("INSERT INTO events (session_id,type,data,timestamp) VALUES (?,?,?,?)")
      .run(id, event.type, JSON.stringify(event), Date.now());
  }

  private writeMessages(id: string, messages: Message[]) {
    this.db.prepare("DELETE FROM messages WHERE session_id = ?").run(id);
    for (const message of messages) this.insertMessage(id, message);
  }

  async replaceMessages(id: string, messages: Message[]): Promise<void> {
    this.db.transaction(() => this.writeMessages(id, messages))();
  }
}
