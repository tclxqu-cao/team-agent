import { readFile, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import type { Session } from "@agent/core";
import { CaAgentFault } from "../../domain/run/fault.js";

type Report = { imported: number; existing: number; active: number; platformOwned: number };

interface LegacyRow {
  id: string;
  parent_id: string | null;
  project_id: string | null;
  title: string;
  status: string;
  created: string;
  updated: string;
  metadata: string;
  cwd: string | null;
}

export async function importLegacySessions(target: Database.Database, source: string, kind: "sqlite" | "tui", cwd: string): Promise<Report> {
  const input = resolve(source);
  const sourceStat = await stat(input);
  if (kind === "sqlite" && sourceStat.isFile()) return importSqlite(target, input, cwd);
  if (kind === "tui" && sourceStat.isDirectory()) return importTui(target, input, cwd);
  throw new CaAgentFault("INVALID_REQUEST", "Legacy storage must be an agent.db file or a TUI .sessions directory");
}

function isPlatformOwned(id: string, projectId: string | null, metadata: Record<string, unknown>) {
  return id === "personal-agent" || id.startsWith("personal-agent:")
    || projectId?.startsWith("collaboration-") || !!metadata.personalAgentBotId || !!metadata.collaborationGroupId;
}

function insertSession(target: Database.Database, row: LegacyRow, cwd: string) {
  target.prepare("INSERT INTO sessions (id, project_id, parent_id, title, status, created, updated, metadata) VALUES (?, NULL, NULL, ?, ?, ?, ?, ?)")
    .run(row.id, row.title, row.status, row.created, row.updated, JSON.stringify({
      ...JSON.parse(row.metadata),
      cwd: row.cwd || cwd,
      platformProjectId: row.project_id || undefined,
    }));
}

function restoreParents(target: Database.Database, rows: LegacyRow[]) {
  const parentExists = target.prepare("SELECT 1 FROM sessions WHERE id=?");
  const update = target.prepare("UPDATE sessions SET parent_id=? WHERE id=?");
  for (const row of rows) {
    if (row.parent_id && row.parent_id !== row.id && parentExists.get(row.parent_id)) update.run(row.parent_id, row.id);
  }
}

function importSqlite(target: Database.Database, file: string, cwd: string): Report {
  const legacy = new Database(file, { readonly: true, fileMustExist: true });
  const result = { imported: 0, existing: 0, active: 0, platformOwned: 0 };
  try {
    return legacy.transaction(() => target.transaction(() => {
      const sessions = legacy.prepare(`SELECT s.*, p.description AS cwd FROM sessions s
        LEFT JOIN projects p ON p.id=s.project_id ORDER BY s.created, s.id`).all() as LegacyRow[];
      const messages = legacy.prepare("SELECT role, content, tool_calls, tool_call_id, name, is_error, presentation, timestamp FROM messages WHERE session_id=? ORDER BY id");
      const events = legacy.prepare("SELECT type, data, timestamp FROM events WHERE session_id=? ORDER BY id");
      const present = target.prepare("SELECT 1 FROM sessions WHERE id=?");
      const writeMessage = target.prepare(`INSERT INTO messages (session_id, role, content, tool_calls, tool_call_id, name, is_error, presentation, timestamp)
        VALUES (@session_id,@role,@content,@tool_calls,@tool_call_id,@name,@is_error,@presentation,@timestamp)`);
      const writeEvent = target.prepare("INSERT INTO events (session_id, type, data, timestamp) VALUES (@session_id,@type,@data,@timestamp)");
      const imported: LegacyRow[] = [];
      for (const session of sessions) {
        if (isPlatformOwned(session.id, session.project_id, JSON.parse(session.metadata))) { result.platformOwned++; continue; }
        if (present.get(session.id)) { result.existing++; continue; }
        if (session.status === "active") { result.active++; continue; }
        insertSession(target, session, cwd);
        for (const row of messages.all(session.id) as Record<string, unknown>[]) writeMessage.run({ session_id: session.id, ...row });
        for (const row of events.all(session.id) as Record<string, unknown>[]) writeEvent.run({ session_id: session.id, ...row });
        result.imported++;
        imported.push(session);
      }
      restoreParents(target, imported);
      return result;
    }).immediate())();
  } finally {
    legacy.close();
  }
}

async function importTui(target: Database.Database, source: string, cwd: string): Promise<Report> {
  const sessions: Session[] = [];
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const session = JSON.parse(await readFile(join(source, entry.name), "utf8")) as Session;
    if (typeof session?.id !== "string" || !Array.isArray(session.messages) || !Array.isArray(session.events)) {
      throw new CaAgentFault("INVALID_REQUEST", "Invalid TUI session file: " + entry.name);
    }
    sessions.push(session);
  }
  return target.transaction(() => {
    const result = { imported: 0, existing: 0, active: 0, platformOwned: 0 };
    const present = target.prepare("SELECT 1 FROM sessions WHERE id=?");
    const messages = target.prepare("INSERT INTO messages (session_id, role, content, tool_calls, tool_call_id, name, is_error, presentation, timestamp) VALUES (?,?,?,?,?,?,?,?,?)");
    const events = target.prepare("INSERT INTO events (session_id,type,data,timestamp) VALUES (?,?,?,?)");
    const imported: LegacyRow[] = [];
    for (const session of sessions) {
      if (isPlatformOwned(session.id, session.projectId, session.metadata ?? {})) { result.platformOwned++; continue; }
      if (present.get(session.id)) { result.existing++; continue; }
      if (session.status === "active") { result.active++; continue; }
      const originalDirectory = session.metadata?.cwd ?? session.metadata?.workingDirectory;
      const row: LegacyRow = {
        id: session.id, title: session.title, status: session.status, created: session.created, updated: session.updated,
        parent_id: session.parentSessionId ?? null, project_id: session.projectId || null,
        cwd: typeof originalDirectory === "string" ? originalDirectory : null, metadata: JSON.stringify(session.metadata ?? {}),
      };
      insertSession(target, row, cwd);
      for (const message of session.messages) messages.run(session.id, message.role, message.content, JSON.stringify(message.toolCalls ?? []),
        message.toolCallId ?? null, message.name ?? null, message.isError ? 1 : 0, message.presentation ? JSON.stringify(message.presentation) : null, Date.now());
      for (const event of session.events) events.run(session.id, event.type, JSON.stringify(event), Date.now());
      result.imported++;
      imported.push(row);
    }
    restoreParents(target, imported);
    return result;
  }).immediate();
}
