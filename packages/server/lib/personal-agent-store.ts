import { randomUUID } from "node:crypto";
import { getDatabase, SQLiteProjectStore, SQLiteSessionStore, type IProjectStore, type Session } from "@agent/core";
import { COMPUTER_USE_SKILL_NAME } from "@agent/computer-use";
import { z } from "zod";
import { withPendingAutoTitle } from "../../core/src/domain/session/SessionTitle";
import { isAgentType, isNativeAgentType, type AgentType, type NativeAgentType } from "../../core/src/shared-kernel/agent-type";
import {
  DEFAULT_PERSONAL_AGENT_TYPES,
  isPersonalAgentSessionId,
  PERSONAL_AGENT_AVATAR_EDGE,
  PERSONAL_AGENT_AVATAR_MAX_LENGTH,
  PERSONAL_AGENT_AVATAR_PREFIX,
  PERSONAL_AGENT_SESSION_ID,
  PERSONAL_AGENT_SESSION_PREFIX,
  type PersonalAgentBot,
  type PersonalAgentConversation,
  type PersonalAgentConversationPage,
  type PersonalAgentProfile,
} from "../../shared/src/contracts/personal-agent";
import { BOT_RUNTIME_IDS } from "./bot-conversation-engine";
import { getServerBaseDir } from "./server-data-dir";
import type { PersonalAgentDelegationRepository } from "./personal-agent-delegation";
import type { PersonalAgentJobRecord, PersonalAgentJobRepository } from "./personal-agent-jobs";

const pngHeader = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const pngEnd = Buffer.from("0000000049454e44ae426082", "hex");

function isPersonalAgentAvatar(value: string): boolean {
  if (value.length > PERSONAL_AGENT_AVATAR_MAX_LENGTH || !value.startsWith(PERSONAL_AGENT_AVATAR_PREFIX)) return false;
  const encoded = value.slice(PERSONAL_AGENT_AVATAR_PREFIX.length);
  const image = Buffer.from(encoded, "base64");
  if (image.length < 45 || image.toString("base64") !== encoded) return false;
  if (!image.subarray(0, pngHeader.length).equals(pngHeader) || !image.subarray(-pngEnd.length).equals(pngEnd)) return false;
  const width = image.readUInt32BE(16);
  return width > 0 && width <= PERSONAL_AGENT_AVATAR_EDGE && image.readUInt32BE(20) === width;
}

export const personalAgentProfileSchema = z.object({
  name: z.string().trim().min(1).max(80),
  avatarDataUrl: z.string().refine(isPersonalAgentAvatar).optional(),
  modelProfileId: z.string().min(1).optional(),
  conversationEngine: z.custom<AgentType>(isAgentType).optional(),
  instructions: z.string().trim().max(4000),
  memory: z.string().trim().max(8000),
  memoryEnabled: z.boolean().optional(),
  computerEnabled: z.boolean().optional(),
  deviceIds: z.array(z.string().uuid()).max(64).transform(ids => [...new Set(ids)]).optional(),
  agentTypes: z.array(z.custom<NativeAgentType>(isNativeAgentType)).max(20)
    .transform(types => [...new Set(types)]).optional(),
  dispatchPermissionMode: z.enum(["request-approval", "full-access"]).optional(),
  projectIds: z.array(z.string().min(1).max(300)).max(100).transform(ids => [...new Set(ids)]),
  skills: z.array(z.string().min(1).max(300)).max(100).transform(names => [...new Set(names)]),
}).strict();

const initialized = new WeakSet<object>();
const defaultProfile: PersonalAgentProfile = {
  name: "我的 Agent", instructions: "", memory: "", projectIds: [], skills: [],
};

export function personalAgentComputerEnabled(profile: PersonalAgentProfile): boolean {
  return profile.computerEnabled ?? profile.skills.includes(COMPUTER_USE_SKILL_NAME);
}

export function personalAgentTypes(profile: PersonalAgentProfile): readonly NativeAgentType[] {
  return profile.agentTypes ?? DEFAULT_PERSONAL_AGENT_TYPES;
}

type BotRow = { id: string; main_session_id: string; payload: string };

export function personalAgentDatabase() {
  const db = getDatabase(getServerBaseDir()).db;
  if (initialized.has(db)) return db;
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS personal_agent_bots (
        id TEXT PRIMARY KEY NOT NULL, main_session_id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, created_at INTEGER NOT NULL,
        deleted_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS personal_agent_memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL REFERENCES personal_agent_bots(id),
        note TEXT NOT NULL, source_session_id TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS personal_agent_memories_bot ON personal_agent_memories(bot_id, id);
      CREATE TABLE IF NOT EXISTS personal_agent_jobs (
        id TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL, updated_at INTEGER NOT NULL,
        bot_id TEXT NOT NULL DEFAULT 'personal-agent', source_session_id TEXT NOT NULL DEFAULT 'personal-agent'
      );
      CREATE TABLE IF NOT EXISTS personal_agent_watches (todo_id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS personal_agent_detached_threads (id TEXT PRIMARY KEY NOT NULL);
    `);
    const botColumns = db.prepare("PRAGMA table_info(personal_agent_bots)").all() as { name: string }[];
    if (!botColumns.some(column => column.name === "deleted_at")) db.exec("ALTER TABLE personal_agent_bots ADD COLUMN deleted_at INTEGER");
    const columns = new Set((db.prepare("PRAGMA table_info(personal_agent_jobs)").all() as { name: string }[]).map(row => row.name));
    if (!columns.has("bot_id")) db.exec("ALTER TABLE personal_agent_jobs ADD COLUMN bot_id TEXT NOT NULL DEFAULT 'personal-agent'");
    if (!columns.has("source_session_id")) db.exec("ALTER TABLE personal_agent_jobs ADD COLUMN source_session_id TEXT NOT NULL DEFAULT 'personal-agent'");
    db.exec("CREATE INDEX IF NOT EXISTS personal_agent_jobs_bot ON personal_agent_jobs(bot_id, source_session_id, updated_at DESC)");
    if (!db.prepare("SELECT 1 FROM personal_agent_bots WHERE id = ?").get(PERSONAL_AGENT_SESSION_ID)) {
      const hasLegacy = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'personal_agent_profile'").get();
      const legacy = hasLegacy ? db.prepare("SELECT payload FROM personal_agent_profile WHERE id = 1").get() as { payload: string } | undefined : undefined;
      const profile = legacy ? personalAgentProfileSchema.parse(JSON.parse(legacy.payload)) : defaultProfile;
      db.prepare("INSERT INTO personal_agent_bots (id, main_session_id, payload, created_at) VALUES (?, ?, ?, ?)")
        .run(PERSONAL_AGENT_SESSION_ID, PERSONAL_AGENT_SESSION_ID, profilePayload(profile), Date.now());
      if (profile.memory) insertMemory(db, PERSONAL_AGENT_SESSION_ID, profile.memory);
    }
  }).immediate();
  initialized.add(db);
  return db;
}

function readPersonalAgentJob(id: string): PersonalAgentJobRecord | undefined {
  const row = personalAgentDatabase().prepare("SELECT payload FROM personal_agent_jobs WHERE id = ?").get(id) as { payload: string } | undefined;
  return row && JSON.parse(row.payload) as PersonalAgentJobRecord;
}

export const personalAgentJobRepository: PersonalAgentJobRepository = {
  reserve(job, botId, sourceSessionId) {
    const result = personalAgentDatabase().prepare(
      "INSERT OR IGNORE INTO personal_agent_jobs (id, payload, updated_at, bot_id, source_session_id) VALUES (?, ?, ?, ?, ?)",
    ).run(job.id, JSON.stringify(job), job.updatedAt, botId, sourceSessionId);
    if (result.changes) return { created: true, job };
    const existing = readPersonalAgentJob(job.id);
    if (!existing) throw new Error("无法读取已存在的派发回执");
    return { created: false, job: existing };
  },
  replaceIfCurrent(previous, updated) {
    const result = personalAgentDatabase().prepare(
      "UPDATE personal_agent_jobs SET payload = ?, updated_at = ? WHERE id = ? AND payload = ?",
    ).run(JSON.stringify(updated), updated.updatedAt, previous.id, JSON.stringify(previous));
    return result.changes ? updated : readPersonalAgentJob(previous.id) ?? previous;
  },
  list(botId, sourceSessionId, limit) {
    const bind = sourceSessionId ? [botId, sourceSessionId] : [botId];
    const rows = personalAgentDatabase().prepare(
      `SELECT payload FROM personal_agent_jobs WHERE bot_id = ?${sourceSessionId ? " AND source_session_id = ?" : ""} ORDER BY updated_at DESC LIMIT ?`,
    ).all(...bind, limit) as { payload: string }[];
    return rows.map(row => JSON.parse(row.payload) as PersonalAgentJobRecord);
  },
};

export function personalAgentProjectStore(): Pick<IProjectStore, "get" | "list"> {
  return new SQLiteProjectStore(getServerBaseDir());
}

export function rememberPersonalAgentWatch(todoId: string, sessionId: string): void {
  personalAgentDatabase().prepare("INSERT OR IGNORE INTO personal_agent_watches (todo_id, session_id) VALUES (?, ?)").run(todoId, sessionId);
}

export function readPersonalAgentWatch(todoId: string): string | undefined {
  const row = personalAgentDatabase().prepare("SELECT session_id FROM personal_agent_watches WHERE todo_id = ?").get(todoId) as { session_id: string } | undefined;
  return row?.session_id;
}

export const personalAgentDelegationRepository: PersonalAgentDelegationRepository = {
  botForSession: personalAgentBotForSession,
  readSession: sessionId => new SQLiteSessionStore(getServerBaseDir()).get(sessionId),
  reserveSession({ sessionId, sourceSessionId, botId, title }) {
    const db = personalAgentDatabase();
    const store = new SQLiteSessionStore(getServerBaseDir());
    return db.transaction(() => {
      if (db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(sessionId)) return null;
      const bot = readPersonalAgentBot(botId);
      const now = new Date().toISOString();
      store.createWithMessages({
        id: sessionId, projectId: "", title, status: "idle", created: now, updated: now,
        metadata: { personalAgentBotId: bot.id, delegatedByPersonalAgentSession: sourceSessionId, delegatedPersonalAgentName: bot.name },
        messages: [], events: [],
      });
      return bot;
    }).immediate();
  },
};

function profilePayload(profile: PersonalAgentProfile) {
  return JSON.stringify({ ...profile, memory: "" });
}

function insertMemory(db: ReturnType<typeof personalAgentDatabase>, botId: string, note: string, sourceSessionId = "") {
  db.prepare("INSERT INTO personal_agent_memories (bot_id, note, source_session_id, created_at) VALUES (?, ?, ?, ?)")
    .run(botId, note, sourceSessionId, Date.now());
}

function botRow(botId: string): BotRow {
  const row = personalAgentDatabase().prepare(`SELECT id, main_session_id, payload FROM personal_agent_bots WHERE id = ? AND deleted_at IS NULL`).get(botId) as BotRow | undefined;
  if (!row) throw new Error("Bot 不存在");
  return row;
}

function summary(row: BotRow): PersonalAgentBot {
  const { name, avatarDataUrl, modelProfileId, conversationEngine, projectIds } = personalAgentProfileSchema.parse(JSON.parse(row.payload));
  return { id: row.id, name, avatarDataUrl, modelProfileId, conversationEngine, projectIds, mainSessionId: row.main_session_id };
}

export function readPersonalAgentBot(botId: string): PersonalAgentBot {
  return summary(botRow(botId));
}

export function listPersonalAgentBots(): PersonalAgentBot[] {
  const rows = personalAgentDatabase().prepare(`SELECT id, main_session_id, payload FROM personal_agent_bots WHERE deleted_at IS NULL
    ORDER BY id = ? DESC, created_at, rowid`).all(PERSONAL_AGENT_SESSION_ID) as BotRow[];
  return rows.map(summary);
}

export function listPersonalAgentDelegates() {
  const rows = personalAgentDatabase().prepare(`SELECT id, main_session_id, payload FROM personal_agent_bots
    WHERE id != ? AND deleted_at IS NULL ORDER BY created_at, rowid`).all(PERSONAL_AGENT_SESSION_ID) as BotRow[];
  return rows.map(row => {
    const { name, instructions } = personalAgentProfileSchema.parse(JSON.parse(row.payload));
    return { botId: row.id, name, role: instructions };
  });
}

export function deletePersonalAgentBot(botId: string): void {
  if (botId === PERSONAL_AGENT_SESSION_ID) throw new Error("默认 Bot 无法删除");
  personalAgentDatabase().prepare(`UPDATE personal_agent_bots SET deleted_at = ?
    WHERE id = ? AND deleted_at IS NULL`).run(Date.now(), botId);
}

export function readPersonalAgentProfile(botId = PERSONAL_AGENT_SESSION_ID): PersonalAgentProfile {
  const row = botRow(botId);
  const notes = personalAgentDatabase().prepare("SELECT note FROM personal_agent_memories WHERE bot_id = ? ORDER BY id").all(botId) as { note: string }[];
  return { ...personalAgentProfileSchema.parse(JSON.parse(row.payload)), memory: notes.map(({ note }) => note).join("\n") };
}

export function personalAgentRuntimeIds(): string[] {
  const rows = personalAgentDatabase().prepare(`
    SELECT backing.value AS id FROM sessions, json_each(sessions.metadata, ?) AS backing
    WHERE (sessions.id = 'personal-agent' OR (sessions.id >= 'personal-agent:' AND sessions.id < 'personal-agent;'))
      AND backing.type = 'text'
    UNION SELECT id FROM personal_agent_detached_threads
  `).all("$." + BOT_RUNTIME_IDS) as Array<{ id: string }>;
  return rows.map(row => row.id);
}

export function personalAgentBotForSession(sessionId: string): string {
  const db = personalAgentDatabase();
  const main = db.prepare(`SELECT id FROM personal_agent_bots WHERE main_session_id = ? AND deleted_at IS NULL`).get(sessionId) as { id: string } | undefined;
  if (main) return main.id;
  const row = isPersonalAgentSessionId(sessionId) ? db.prepare(`
    SELECT b.id FROM sessions s JOIN personal_agent_bots b ON b.id = json_extract(s.metadata, '$.personalAgentBotId')
    WHERE s.id = ? AND b.deleted_at IS NULL
  `).get(sessionId) as { id: string } | undefined : undefined;
  if (!row) throw new Error("Bot 会话不存在");
  return row.id;
}

export function insertPersonalAgentBot(profile: PersonalAgentProfile): PersonalAgentBot {
  const db = personalAgentDatabase();
  const id = randomUUID();
  const mainSessionId = PERSONAL_AGENT_SESSION_PREFIX + id;
  const payload = profilePayload(profile);
  db.transaction(() => {
    db.prepare("INSERT INTO personal_agent_bots (id, main_session_id, payload, created_at) VALUES (?, ?, ?, ?)")
      .run(id, mainSessionId, payload, Date.now());
    if (profile.memory) insertMemory(db, id, profile.memory);
  })();
  return summary({ id, main_session_id: mainSessionId, payload });
}

export function insertPersonalAgentFork(source: Session, messages: Session["messages"], now: string): Session {
  const db = personalAgentDatabase();
  const store = new SQLiteSessionStore(getServerBaseDir());
  return db.transaction(() => {
    const sourceProfile = readPersonalAgentProfile(personalAgentBotForSession(source.id));
    const bot = insertPersonalAgentBot({ ...sourceProfile, name: sourceProfile.name.slice(0, 76) + "（分叉）" });
    return store.createWithMessages({
      id: bot.mainSessionId, title: bot.name, projectId: "",
      metadata: { personalAgentBotId: bot.id, permissionMode: source.metadata.permissionMode, forkedFrom: source.id },
      status: "idle", messages, events: [], created: now, updated: now,
    });
  }).immediate();
}

export function updatePersonalAgentProfile(botId: string, profile: PersonalAgentProfile, previous: PersonalAgentProfile): boolean {
  const db = personalAgentDatabase();
  return db.transaction(() => {
    const current = readPersonalAgentProfile(botId);
    if (JSON.stringify(current) !== JSON.stringify(previous)) return false;
    db.prepare("UPDATE personal_agent_bots SET payload = ? WHERE id = ?").run(profilePayload(profile), botId);
    if (current.memory !== profile.memory) {
      db.prepare("DELETE FROM personal_agent_memories WHERE bot_id = ?").run(botId);
      if (profile.memory) insertMemory(db, botId, profile.memory);
    }
    if (current.name !== profile.name) db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(profile.name, botRow(botId).main_session_id);
    return true;
  }).immediate();
}

export function rememberPersonalAgentPreference(note: string, botId = PERSONAL_AGENT_SESSION_ID, sourceSessionId?: string): string {
  const db = personalAgentDatabase();
  return db.transaction(() => {
    if (sourceSessionId && personalAgentBotForSession(sourceSessionId) !== botId) throw new Error("Bot 会话身份不匹配");
    const { memory, memoryEnabled } = readPersonalAgentProfile(botId);
    if (memoryEnabled === false) throw new Error("此 Bot 的长期记忆已关闭");
    if (memory === note || memory.split("\n").includes(note)) return memory;
    const next = [memory, note].filter(Boolean).join("\n");
    if (next.length > 8000) throw new Error("记忆已满，请在 Bot 设置中整理");
    insertMemory(db, botId, note, sourceSessionId);
    return next;
  }).immediate();
}

export function listPersonalAgentConversations(bot: PersonalAgentBot): PersonalAgentConversation[] {
  const db = personalAgentDatabase();
  const rows = db.prepare(`SELECT id, title FROM sessions
    WHERE id != ? AND id LIKE 'personal-agent:%' AND json_extract(metadata, '$.personalAgentBotId') = ?
    ORDER BY updated DESC, id`).all(bot.mainSessionId, bot.id) as { id: string; title: string }[];
  return [{ id: bot.mainSessionId, title: bot.name, main: true }, ...rows.map(row => ({ ...row, main: false }))];
}

const conversationCursor = z.tuple([z.string().min(1).max(64), z.string().min(1).max(200)]);
const conversationsPerPage = 20;

export function pagePersonalAgentConversations(botId: string, cursor?: string): PersonalAgentConversationPage {
  const bot = readPersonalAgentBot(botId);
  const db = personalAgentDatabase();
  const boundary = cursor === undefined
    ? undefined
    : conversationCursor.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
  const main = !boundary && db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(bot.mainSessionId)
    ? [{ id: bot.mainSessionId, title: bot.name, main: true }]
    : [];
  const limit = conversationsPerPage - main.length;
  const rows = db.prepare(`SELECT id, title, updated FROM sessions
    WHERE id >= 'personal-agent:' AND id < 'personal-agent;' AND id != ?
      AND json_extract(metadata, '$.personalAgentBotId') = ?
      ${boundary ? "AND (updated, id) < (?, ?)" : ""}
    ORDER BY updated DESC, id DESC LIMIT ?`)
    .all(bot.mainSessionId, bot.id, ...(boundary ?? []), limit + 1) as { id: string; title: string; updated: string }[];
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: [...main, ...page.map(({ id, title }) => ({ id, title, main: false }))],
    nextCursor: rows.length > limit && last
      ? Buffer.from(JSON.stringify([last.updated, last.id])).toString("base64url")
      : null,
  };
}

export function deletePersonalAgentConversation(botId: string, sessionId: string): boolean {
  const bot = readPersonalAgentBot(botId);
  if (!isPersonalAgentSessionId(sessionId)) return false;
  const db = personalAgentDatabase();
  return db.transaction(() => {
    const owned = db.prepare(`SELECT metadata FROM sessions WHERE id = ?
      AND (id = ? OR json_extract(metadata, '$.personalAgentBotId') = ?)`)
      .get(sessionId, bot.mainSessionId, bot.id) as { metadata: string } | undefined;
    if (!owned) return false;
    // Keep previously private native transcripts out of the general session catalog.
    db.prepare(`INSERT OR IGNORE INTO personal_agent_detached_threads
      SELECT value FROM json_each(?, ?) WHERE type = 'text'`).run(owned.metadata, "$." + BOT_RUNTIME_IDS);
    db.prepare("DELETE FROM personal_agent_watches WHERE session_id = ?").run(sessionId);
    db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
    return true;
  }).immediate();
}

export async function openPersonalAgentSession(botId = PERSONAL_AGENT_SESSION_ID, sessionId?: string, newTitle?: string) {
  const bot = readPersonalAgentBot(botId);
  const store = new SQLiteSessionStore(getServerBaseDir());
  const id = newTitle !== undefined ? PERSONAL_AGENT_SESSION_PREFIX + randomUUID() : sessionId ?? bot.mainSessionId;
  if (newTitle === undefined && personalAgentBotForSession(id) !== botId) throw new Error("Bot 会话身份不匹配");
  const findSession = () => personalAgentDatabase().prepare("SELECT id, title, COALESCE(project_id, '') AS projectId FROM sessions WHERE id = ?")
    .get(id) as { id: string; title: string; projectId: string } | undefined;
  const existing = findSession();
  if (existing) return existing;
  if (newTitle === undefined && id !== bot.mainSessionId) throw new Error("Bot 会话不存在");
  const now = new Date().toISOString();
  const title = newTitle || bot.name;
  const metadata = { personalAgentBotId: botId };
  try {
    return await store.create({
      id, title, projectId: "", metadata: newTitle === undefined ? metadata : withPendingAutoTitle(title, metadata),
      status: "idle", messages: [], events: [], created: now, updated: now,
    });
  } catch (error) {
    // Parallel opens of the default chat share the session created first.
    const created = findSession();
    if (created) return created;
    throw error;
  }
}
