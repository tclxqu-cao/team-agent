import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import {
  cancelQueuedSessionMessage,
  cancelSessionGoal,
  completeSteeredSessionGoal,
  enqueueSessionGoal,
  enqueueSessionMessage,
  finishActiveSessionGoal,
  createRunResult,
  type RunTerminalEvent,
  NEW_SESSION_PLACEHOLDER_TITLE,
  normalizeToolPermissionMode,
  promoteNextSessionQueueItem,
  queuedSessionMessages,
  readSessionGoalState,
  reorderQueuedSessionGoals,
  updateSessionGoal,
  reorderQueuedSessionMessages,
  sessionQueueItemKind,
  SQLiteDatabase,
  SQLiteEngineSwitchRepository,
  updateQueuedSessionMessage,
  type AgentEvent,
  type SessionGoal,
  type SessionGoalState,
  type SessionMessagePayload,
  type ToolPermissionMode,
} from "@agent/core";
import type {
  CodexDiskSessionCatalogEntry,
  CodexSessionCatalogRepository,
} from "../codex/session/codex-session-disk-catalog.js";
import { supportsContextFork } from "../session/context-session-fork.js";
import { RuntimeNotificationOutbox } from "../execution/runtime-notification-outbox";
import type { RuntimeTodoContext } from "../execution/runtime-tool-injection";
import {
  type AgentType,
  type ImportedAgentWorkspace,
  type ImportedAgentWorkspaceRepository,
  type SessionCompatibility,
  type SessionOccupancy,
  type UnifiedSessionDetail,
  type UnifiedSessionSummary,
  RuntimeSessionError,
} from "../types.js";
import type {
  NativeAgentType,
  NativeRuntimeController,
  BrokerRunEvent,
  BrokerQueuedMessageInput,
  NativeRuntimeBrokerSnapshot,
  BrokerRunRecord,
  BrokerRunAdmission,
} from "./contracts.js";
import type {
  SessionHistoryFacts,
  SessionProjectionOptions,
  SessionSummaryFacts,
  StoredTurnCompletionRow,
} from "./session-projection.js";
import { BROKER_RESTART_MESSAGE, parsePendingSession, parseAgentEvent, isTerminalEvent } from "./session-state.js";
import { RunEventCache } from "./run-event-cache.js";
import type { BrokerState } from "./state.js";

const EXTERNAL_OBSERVATION_DEBOUNCE_MS = 5_000;
const TERMINAL_RETENTION_MS = 10 * 60_000;

interface BrokerLockRecord {
  sessionId: string;
  occupancy: SessionOccupancy;
  revision: number;
  sampleState: "occupied" | "clean" | null;
  sampleAt: number | null;
}

interface StoredRunRow {
  session_id: string;
  run_id: string;
  agent_type: AgentType;
  native_session_id: string;
  input: string;
  permission_mode: ToolPermissionMode;
  controller: NativeRuntimeController;
  status: "active" | "terminal";
  next_sequence: number;
  created_at: number;
  terminal_at: number | null;
  goal_id?: string | null;
}

interface StoredImportedWorkspaceRow {
  workspace_id: string;
  agent_type: NativeAgentType;
  normalized_path: string;
  name: string;
  created_at: number;
}

interface StoredLockRow {
  session_id: string;
  occupancy: SessionOccupancy;
  revision: number;
  sample_state: "occupied" | "clean" | null;
  sample_at: number | null;
}

interface StoredCodexCatalogRow {
  canonical_path: string;
  size: number;
  mtime_ns: string;
  native_session_id: string;
  probeable: number;
  producer_version: string | null;
  cwd: string;
  created: string;
  updated: string;
  parent_session_id: string | null;
  format_key: string | null;
  compatibility: string;
}

interface SnapshotProjection {
  run: BrokerRunRecord | null;
  events: BrokerRunEvent[];
}

/**
 * Durable state owned by exactly one local broker. The socket makes this a
 * cross-process boundary while SQLite makes page reloads independent of a
 * particular Next.js route or Electron renderer instance.
 */
export class SQLiteBrokerState implements BrokerState, ImportedAgentWorkspaceRepository, CodexSessionCatalogRepository {
  readonly todoOutbox: RuntimeNotificationOutbox;
  private readonly database: SQLiteDatabase;
  private readonly latestCompletion: ReturnType<SQLiteDatabase["db"]["prepare"]>;
  private closed = false;
  private readonly runEvents = new RunEventCache();
  readonly engineSwitch: SQLiteEngineSwitchRepository;

  constructor(
    directory: string,
    private readonly now: () => number,
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    try { chmodSync(directory, 0o700); } catch { /* Best effort on filesystems without POSIX modes. */ }
    this.database = new SQLiteDatabase(directory);
    this.todoOutbox = new RuntimeNotificationOutbox(this.database.db);
    this.engineSwitch = new SQLiteEngineSwitchRepository(this.database.db);
    this.database.db.exec(`
      CREATE TABLE IF NOT EXISTS native_runtime_message_receipt (
        session_id TEXT NOT NULL, source_message_id TEXT NOT NULL, queue_item_id TEXT NOT NULL,
        item TEXT NOT NULL, status TEXT NOT NULL, run_id TEXT, terminal_sequence INTEGER, terminal_event TEXT, steering_turn_id TEXT,
        PRIMARY KEY(session_id, source_message_id), UNIQUE(session_id, queue_item_id)
      );
      CREATE TABLE IF NOT EXISTS native_runtime_policy (
        session_id TEXT PRIMARY KEY,
        permission_mode TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_runtime_run (
        run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        agent_type TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        input TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        controller TEXT NOT NULL,
        status TEXT NOT NULL,
        next_sequence INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        terminal_at INTEGER,
        goal_id TEXT
      );
      CREATE TABLE IF NOT EXISTS native_runtime_stop_intent (
        session_id TEXT PRIMARY KEY, stopped_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS native_runtime_active_run_per_session
        ON native_runtime_run(session_id) WHERE status = 'active';
      CREATE INDEX IF NOT EXISTS native_runtime_runs_by_session
        ON native_runtime_run(session_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS native_runtime_turn_completion (
        run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        input TEXT NOT NULL,
        final_text TEXT NOT NULL,
        duration_ms INTEGER NOT NULL,
        completed_at INTEGER NOT NULL,
        result TEXT,
        final_message_id TEXT
      );
      CREATE INDEX IF NOT EXISTS native_runtime_turn_completion_by_session
        ON native_runtime_turn_completion(session_id, completed_at ASC, run_id ASC);
      CREATE TABLE IF NOT EXISTS native_runtime_event (
        run_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(run_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS native_runtime_approval (
        question_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS native_runtime_acp_question (
        question_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        input TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS native_runtime_acp_question_session
        ON native_runtime_acp_question(session_id, created_at);
      CREATE INDEX IF NOT EXISTS native_runtime_approval_by_run
        ON native_runtime_approval(run_id, state);
      CREATE TABLE IF NOT EXISTS native_runtime_lock (
        session_id TEXT PRIMARY KEY,
        occupancy TEXT NOT NULL,
        revision INTEGER NOT NULL,
        sample_state TEXT,
        sample_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_runtime_goal_state (
        session_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_runtime_pending_session (
        session_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_runtime_session_title (
        session_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        auto_title_pending INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_runtime_hidden_session (
        session_id TEXT PRIMARY KEY,
        hidden_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS native_runtime_imported_workspace (
        workspace_id TEXT PRIMARY KEY,
        agent_type TEXT NOT NULL,
        normalized_path TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(agent_type, normalized_path)
      );
      CREATE INDEX IF NOT EXISTS native_runtime_imported_workspace_order
        ON native_runtime_imported_workspace(agent_type, created_at ASC, workspace_id ASC);
      CREATE TABLE IF NOT EXISTS native_runtime_workspace_root_alias (
        agent_type TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        normalized_path TEXT NOT NULL,
        PRIMARY KEY(agent_type, workspace_id, normalized_path)
      );
      CREATE TABLE IF NOT EXISTS codex_session_catalog (
        canonical_path TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        mtime_ns TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        probeable INTEGER NOT NULL,
        producer_version TEXT,
        cwd TEXT NOT NULL,
        created TEXT NOT NULL,
        updated TEXT NOT NULL,
        parent_session_id TEXT,
        format_key TEXT,
        compatibility TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        registry_version INTEGER NOT NULL,
        reader_version TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS codex_session_catalog_native_id
        ON codex_session_catalog(native_session_id);
    `);
    const runColumns = this.database.db.prepare("PRAGMA table_info(native_runtime_run)").all() as Array<{ name: string }>;
    if (!runColumns.some((column) => column.name === "goal_id")) {
      this.database.db.exec("ALTER TABLE native_runtime_run ADD COLUMN goal_id TEXT");
    }
    const completionColumns = this.database.db.prepare("PRAGMA table_info(native_runtime_turn_completion)").all() as Array<{ name: string }>;
    if (!completionColumns.some((column) => column.name === "result")) {
      this.database.db.exec("ALTER TABLE native_runtime_turn_completion ADD COLUMN result TEXT");
    }
    if (!completionColumns.some((column) => column.name === "final_message_id")) {
      this.database.db.transaction(() => {
        this.database.db.exec(`
          ALTER TABLE native_runtime_turn_completion ADD COLUMN final_message_id TEXT;
          UPDATE native_runtime_turn_completion AS completion SET final_message_id = (
            SELECT json_extract(event.payload, '$.forkPoint.messageId')
            FROM native_runtime_event event WHERE event.run_id = completion.run_id
            ORDER BY sequence DESC LIMIT 1
          );
        `);
      })();
    }
    this.latestCompletion = this.database.db.prepare(`
      SELECT completion.completed_at, completion.result,
        CASE WHEN completion.result IS NULL THEN (
          SELECT event.payload FROM native_runtime_event event
          WHERE event.run_id = completion.run_id ORDER BY event.sequence DESC LIMIT 1
        ) END AS terminal_event
      FROM native_runtime_turn_completion completion
      WHERE completion.session_id = ?
      ORDER BY completion.completed_at DESC, completion.run_id DESC LIMIT 1
    `);
    const receiptColumns = this.database.db.prepare("PRAGMA table_info(native_runtime_message_receipt)").all() as Array<{ name: string }>;
    if (!receiptColumns.some(column => column.name === "steering_turn_id")) {
      this.database.db.exec("ALTER TABLE native_runtime_message_receipt ADD COLUMN steering_turn_id TEXT");
    }
  }

  close(): void {
    this.todoOutbox.close();
    if (this.closed) return;
    this.closed = true;
    this.runEvents.clear();
    this.database.close();
  }

  forkHandoffForSession(sessionId: string) {
    return this.engineSwitch.handoffs.forkForSession(sessionId);
  }

  load(options: {
    schemaVersion: number;
    registryVersion: number;
    readerVersion: string;
  }): CodexDiskSessionCatalogEntry[] {
    const rows = this.database.db.prepare(`
      SELECT canonical_path, size, mtime_ns, native_session_id, probeable,
             producer_version, cwd, created, updated, parent_session_id,
             format_key, compatibility
      FROM codex_session_catalog
      WHERE schema_version = ? AND registry_version = ? AND reader_version = ?
      ORDER BY updated DESC, native_session_id ASC
    `).all(options.schemaVersion, options.registryVersion, options.readerVersion) as StoredCodexCatalogRow[];
    return rows.flatMap((row) => {
      try {
        return [{
          canonicalPath: row.canonical_path,
          size: row.size,
          mtimeNs: row.mtime_ns,
          nativeSessionId: row.native_session_id,
          probeable: row.probeable === 1,
          ...(row.producer_version ? { producerVersion: row.producer_version } : {}),
          cwd: row.cwd,
          created: row.created,
          updated: row.updated,
          ...(row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
          ...(row.format_key ? { formatKey: row.format_key } : {}),
          compatibility: JSON.parse(row.compatibility) as SessionCompatibility,
        } satisfies CodexDiskSessionCatalogEntry];
      } catch {
        return [];
      }
    });
  }

  replace(entries: readonly CodexDiskSessionCatalogEntry[], options: {
    schemaVersion: number;
    registryVersion: number;
    readerVersion: string;
  }): void {
    const replaceAll = this.database.db.transaction(() => {
      this.database.db.prepare("DELETE FROM codex_session_catalog").run();
      const insert = this.database.db.prepare(`
        INSERT INTO codex_session_catalog(
          canonical_path, size, mtime_ns, native_session_id, probeable,
          producer_version, cwd, created, updated, parent_session_id,
          format_key, compatibility, schema_version, registry_version, reader_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const entry of entries) {
        insert.run(
          entry.canonicalPath,
          entry.size,
          entry.mtimeNs,
          entry.nativeSessionId,
          entry.probeable ? 1 : 0,
          entry.producerVersion ?? null,
          entry.cwd,
          entry.created,
          entry.updated,
          entry.parentSessionId ?? null,
          entry.formatKey ?? null,
          JSON.stringify(entry.compatibility),
          options.schemaVersion,
          options.registryVersion,
          options.readerVersion,
        );
      }
    });
    replaceAll();
  }

  updateCompatibility(
    canonicalPath: string,
    size: number,
    mtimeNs: string,
    compatibility: SessionCompatibility,
  ): void {
    this.database.db.prepare(`
      UPDATE codex_session_catalog SET compatibility = ?
      WHERE canonical_path = ? AND size = ? AND mtime_ns = ?
    `).run(JSON.stringify(compatibility), canonicalPath, size, mtimeNs);
  }

  list(agentType: NativeAgentType): ImportedAgentWorkspace[] {
    const rows = this.database.db.prepare(`
      SELECT workspace_id, agent_type, normalized_path, name, created_at
      FROM native_runtime_imported_workspace
      WHERE agent_type = ?
      ORDER BY created_at ASC, workspace_id ASC
    `).all(agentType) as StoredImportedWorkspaceRow[];
    return rows.map(toImportedWorkspace);
  }

  findByPath(agentType: NativeAgentType, normalizedPath: string): ImportedAgentWorkspace | null {
    const row = this.database.db.prepare(`
      SELECT workspace_id, agent_type, normalized_path, name, created_at
      FROM native_runtime_imported_workspace
      WHERE agent_type = ? AND normalized_path = ?
    `).get(agentType, normalizedPath) as StoredImportedWorkspaceRow | undefined;
    return row ? toImportedWorkspace(row) : null;
  }

  findImportedWorkspace(agentType: NativeAgentType, workspaceId: string): ImportedAgentWorkspace | null {
    const row = this.database.db.prepare(`
      SELECT workspace_id, agent_type, normalized_path, name, created_at
      FROM native_runtime_imported_workspace
      WHERE agent_type = ? AND workspace_id = ?
    `).get(agentType, workspaceId) as StoredImportedWorkspaceRow | undefined;
    return row ? toImportedWorkspace(row) : null;
  }

  save(workspace: ImportedAgentWorkspace): { workspace: ImportedAgentWorkspace; existing: boolean } {
    const result = this.database.db.prepare(`
      INSERT OR IGNORE INTO native_runtime_imported_workspace(
        workspace_id, agent_type, normalized_path, name, created_at
      ) VALUES (?, ?, ?, ?, ?)
    `).run(
      workspace.workspaceId,
      workspace.agentType,
      workspace.normalizedPath,
      workspace.name,
      workspace.createdAt,
    );
    return {
      workspace: this.findByPath(workspace.agentType, workspace.normalizedPath) ?? workspace,
      existing: result.changes === 0,
    };
  }

  listWorkspaceRootAliases(agentType: NativeAgentType, workspaceId: string): string[] {
    const rows = this.database.db.prepare(`
      SELECT normalized_path FROM native_runtime_workspace_root_alias
      WHERE agent_type = ? AND workspace_id = ? ORDER BY normalized_path ASC
    `).all(agentType, workspaceId) as Array<{ normalized_path: string }>;
    return rows.map((row) => row.normalized_path);
  }

  saveWorkspaceRootAlias(agentType: NativeAgentType, workspaceId: string, normalizedPath: string): void {
    this.database.db.prepare(`
      INSERT OR IGNORE INTO native_runtime_workspace_root_alias(agent_type, workspace_id, normalized_path)
      VALUES (?, ?, ?)
    `).run(agentType, workspaceId, normalizedPath);
  }

  recoverInterruptedRuns(endInterruptedGoals = false): void {
    const runs = this.database.db.prepare(
      "SELECT * FROM native_runtime_run WHERE status = 'active'",
    ).all() as StoredRunRow[];
    for (const row of runs) {
      this.appendTerminal(row.run_id, {
        type: "error",
        code: "NATIVE_PROTOCOL_ERROR",
        message: BROKER_RESTART_MESSAGE,
      });
      const activeItem = this.getGoalState(row.session_id).active;
      if (
        row.goal_id
        && activeItem?.id === row.goal_id
        && (endInterruptedGoals || sessionQueueItemKind(activeItem) === "message")
      ) {
        const reason = sessionQueueItemKind(activeItem) === "message"
          ? "Native runtime restarted during this message."
          : BROKER_RESTART_MESSAGE;
        this.finishGoal(row.session_id, row.goal_id, "failed", reason);
      }
    }
    this.pruneExpiredTerminals();
  }

  getPermissionMode(sessionId: string): ToolPermissionMode {
    const row = this.database.db.prepare(
      "SELECT permission_mode FROM native_runtime_policy WHERE session_id = ?",
    ).get(sessionId) as { permission_mode?: unknown } | undefined;
    return normalizeToolPermissionMode(row?.permission_mode);
  }

  setPermissionMode(sessionId: string, permissionMode: ToolPermissionMode): ToolPermissionMode {
    const mode = normalizeToolPermissionMode(permissionMode);
    this.database.db.prepare(`
      INSERT INTO native_runtime_policy(session_id, permission_mode, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET permission_mode=excluded.permission_mode, updated_at=excluded.updated_at
    `).run(sessionId, mode, this.now());
    return mode;
  }

  trackPendingAutoTitle(sessionId: string, title: string): void {
    if (title !== NEW_SESSION_PLACEHOLDER_TITLE) return;
    this.database.db.prepare(`
      INSERT OR IGNORE INTO native_runtime_session_title(
        session_id, title, auto_title_pending, updated_at
      ) VALUES (?, ?, 1, ?)
    `).run(sessionId, title, this.now());
  }

  getDisplayTitle(sessionId: string): string | null {
    const row = this.database.db.prepare(
      "SELECT title FROM native_runtime_session_title WHERE session_id = ?",
    ).get(sessionId) as { title?: string } | undefined;
    return row?.title ?? null;
  }

  listPendingSessions(): UnifiedSessionSummary[] {
    const rows = this.database.db.prepare(
      "SELECT payload FROM native_runtime_pending_session ORDER BY updated_at DESC",
    ).all() as Array<{ payload: string }>;
    return rows.flatMap((row) => {
      const parsed = parsePendingSession(row.payload);
      return parsed ? [parsed] : [];
    });
  }

  savePendingSession(session: UnifiedSessionSummary): void {
    this.database.db.prepare(`
      INSERT INTO native_runtime_pending_session(session_id, payload, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at
    `).run(session.id, JSON.stringify(session), this.now());
  }

  deletePendingSession(sessionId: string): void {
    this.database.db.prepare(
      "DELETE FROM native_runtime_pending_session WHERE session_id = ?",
    ).run(sessionId);
  }

  assertSessionCanHide(sessionId: string): void {
    if (this.activeRun(sessionId)) {
      throw new RuntimeSessionError("Session is currently running", "SESSION_OCCUPIED");
    }
  }

  hideSession(sessionId: string): void {
    const hide = this.database.db.transaction(() => {
      this.assertSessionCanHide(sessionId);
      this.database.db.prepare(`
        INSERT OR IGNORE INTO native_runtime_hidden_session(session_id, hidden_at)
        VALUES (?, ?)
      `).run(sessionId, this.now());
      this.database.db.prepare(
        "DELETE FROM native_runtime_pending_session WHERE session_id = ?",
      ).run(sessionId);
      this.database.db.prepare(
        "DELETE FROM native_runtime_goal_state WHERE session_id = ?",
      ).run(sessionId);
      this.database.db.prepare(
        "DELETE FROM native_runtime_turn_completion WHERE session_id = ?",
      ).run(sessionId);
    });
    hide();
  }

  isSessionHidden(sessionId: string): boolean {
    return Boolean(this.database.db.prepare(
      "SELECT 1 AS hidden FROM native_runtime_hidden_session WHERE session_id = ?",
    ).get(sessionId));
  }

  filterHiddenSessions(sessions: UnifiedSessionSummary[]): UnifiedSessionSummary[] {
    const hiddenIds = new Set((this.database.db.prepare(
      "SELECT session_id FROM native_runtime_hidden_session",
    ).all() as Array<{ session_id: string }>).map((row) => row.session_id));
    return sessions.filter((session) => !hiddenIds.has(session.id));
  }

  assertSessionVisible(sessionId: string): void {
    if (this.isSessionHidden(sessionId)) {
      throw new RuntimeSessionError(`Native session not found: ${sessionId}`, "SESSION_NOT_FOUND");
    }
  }

  getGoalState(sessionId: string): SessionGoalState {
    const row = this.database.db.prepare(
      "SELECT payload FROM native_runtime_goal_state WHERE session_id = ?",
    ).get(sessionId) as { payload?: string } | undefined;
    if (!row?.payload) return readSessionGoalState(undefined);
    try {
      return readSessionGoalState({ goalState: JSON.parse(row.payload) });
    } catch {
      return readSessionGoalState(undefined);
    }
  }

  enqueueGoal(sessionId: string, objective: string, sourceMessageId?: string): SessionGoalState {
    return this.database.db.transaction(() => {
      this.assertEngineThreadRunnable(sessionId);
      return this.updateGoalState(sessionId, (state) => enqueueSessionGoal(state, {
        id: randomUUID(),
        sessionId,
        objective,
        sourceMessageId,
        now: this.now(),
        activate: !this.activeRun(sessionId),
      }));
    })();
  }

  enqueueMessage(sessionId: string, input: BrokerQueuedMessageInput): SessionGoalState {
    return this.database.db.transaction(() => {
      this.assertEngineThreadRunnable(sessionId);
      const state = this.getGoalState(sessionId);
      const receipt = this.database.db.prepare(
        "SELECT item,status FROM native_runtime_message_receipt WHERE session_id=? AND source_message_id=?"
      ).get(sessionId, input.sourceMessageId) as { item: string; status: import("@agent/core").SessionGoal["status"] } | undefined;
      if (receipt) {
        if ([state.active, ...state.queued, ...state.history].some(item => item?.sourceMessageId === input.sourceMessageId)) return state;
        const item = { ...JSON.parse(receipt.item), status: receipt.status === "queued" ? "failed" : receipt.status };
        return { ...state, history: [...state.history, item] };
      }
      const next = this.updateGoalState(sessionId, current => enqueueSessionMessage(current, {
        id: randomUUID(), sessionId, objective: input.content, sourceMessageId: input.sourceMessageId,
        messagePayload: input.messagePayload, now: this.now(), activate: !this.activeRun(sessionId),
      }));
      const item = [next.active, ...next.queued, ...next.history].find(item => item?.sourceMessageId === input.sourceMessageId);
      if (!item) throw new RuntimeSessionError("Message receipt was not persisted", "NATIVE_PROTOCOL_ERROR");
      this.database.db.prepare(
        "INSERT INTO native_runtime_message_receipt(session_id,source_message_id,queue_item_id,item,status) VALUES(?,?,?,?,?)"
      ).run(sessionId, input.sourceMessageId, item.id, JSON.stringify(item), item.status);
      return next;
    })();
  }

  startedMessage(sessionId: string, sourceMessageId: string): boolean {
    return !!this.database.db.prepare(
      "SELECT 1 FROM native_runtime_message_receipt WHERE session_id=? AND source_message_id=? AND run_id IS NOT NULL"
    ).get(sessionId, sourceMessageId);
  }

  todoContextForRun(run: BrokerRunRecord, context: RuntimeTodoContext | undefined): RuntimeTodoContext | undefined {
    if (!context?.executionId) return context;
    if (!run.goalId) return undefined;
    // The scheduler uses the occurrence id as the durable message source id.
    const receipt = this.database.db.prepare(`
      SELECT 1 FROM native_runtime_message_receipt
      WHERE session_id=? AND source_message_id=? AND queue_item_id=? AND run_id=?
    `).get(run.sessionId, context.executionId, run.goalId, run.runId);
    return receipt ? context : undefined;
  }

  reorderGoals(sessionId: string, orderedIds: readonly string[]): SessionGoalState {
    return this.updateGoalState(sessionId, (state) => reorderQueuedSessionGoals(state, orderedIds));
  }

  updateGoal(sessionId: string, goalId: string, objective: string): SessionGoalState {
    return this.updateGoalState(sessionId, state => updateSessionGoal(state, goalId, objective, this.now()));
  }

  reorderMessages(sessionId: string, orderedIds: readonly string[]): SessionGoalState {
    return this.updateGoalState(sessionId, (state) => reorderQueuedSessionMessages(state, orderedIds));
  }

  updateMessage(
    sessionId: string,
    messageId: string,
    content: string,
    messagePayload?: SessionMessagePayload,
  ): SessionGoalState {
    return this.updateGoalState(sessionId, (state) => updateQueuedSessionMessage(
      state,
      messageId,
      content,
      messagePayload,
      this.now(),
    ));
  }

  cancelGoal(sessionId: string, goalId: string): SessionGoalState {
    return this.updateGoalState(sessionId, (state) => cancelSessionGoal(state, goalId, this.now()));
  }

  cancelMessage(sessionId: string, messageId: string): SessionGoalState {
    return this.updateGoalState(sessionId, (state) => cancelQueuedSessionMessage(state, messageId));
  }

  // Copilot drops the pending message on consumption. Keep the last native
  // part visible at dispatch in the receipt, even after run events expire.
  private steeringReceipt(item: SessionGoal, run: BrokerRunRecord | null): string {
    if (run?.agentType !== "copilot") return JSON.stringify(item);
    const events = this.readRunEvents(run.runId, run.nextSequence, 0);
    for (let index = events.length - 1; index >= 0; index--) {
      const { event } = events[index];
      if (!("turnId" in event) || !event.turnId) continue;
      const part = event.type === "text_chunk" || event.type === "reasoning_summary_delta" ? event.itemId
        : event.type === "tool_call" ? `${event.toolCall.id}:call`
        : event.type === "tool_result" ? `${event.result.toolCallId}:result` : undefined;
      if (!part) continue;
      const steeringOffset = event.type === "text_chunk" ? events.reduce((length, entry) => {
        const delta = entry.event;
        return delta.type === "text_chunk" && delta.turnId === event.turnId && delta.itemId === part
          ? length + delta.text.length : length;
      }, 0) : undefined;
      return JSON.stringify({ ...item, steeringAfter: `${event.turnId}:${part}`, steeringOffset });
    }
    return JSON.stringify({ ...item, steeringAfter: "user" });
  }

  completeSteeredMessage(sessionId: string, messageId: string, run: BrokerRunRecord | null): SessionGoalState {
    const runId = run?.runId ?? null;
    return this.database.db.transaction(() => {
      const next = this.updateGoalState(sessionId, state => {
        const item = state.queued.find(candidate => candidate.id === messageId && candidate.kind === "message");
        if (!item) return state;
        return { ...state, queued: state.queued.filter(candidate => candidate.id !== messageId), history: [
          ...state.history,
          { ...item, status: "completed" as const, position: 0, updatedAt: this.now(), lastReason: "steered" },
        ] };
      });
      const item = next.history.find(candidate => candidate.id === messageId && candidate.lastReason === "steered");
      const nativeTurn = runId ? this.database.db.prepare(
        "SELECT json_extract(payload,'$.turnId') AS turn_id FROM native_runtime_event WHERE run_id=? AND json_extract(payload,'$.turnId') IS NOT NULL ORDER BY sequence ASC LIMIT 1",
      ).get(runId) as { turn_id: string } | undefined : undefined;
      if (item) this.database.db.prepare(
        "UPDATE native_runtime_message_receipt SET item=?,status='completed',run_id=?,steering_turn_id=? WHERE session_id=? AND queue_item_id=?",
      ).run(this.steeringReceipt(item, run), runId, nativeTurn?.turn_id ?? null, sessionId, messageId);
      return next;
    })();
  }

  completeSteeredGoal(sessionId: string, goal: SessionGoal, run: BrokerRunRecord): SessionGoalState {
    return this.database.db.transaction(() => {
      const next = this.updateGoalState(sessionId, state => completeSteeredSessionGoal(state, goal.id, this.now()));
      const completed = next.history.find(item => item.id === goal.id && item.lastReason === "steered");
      if (completed && (run.agentType === "copilot" || run.agentType === "claude-code")) this.insertSteeringReceipt(run, completed);
      return next;
    })();
  }

  recordDirectSteer(run: BrokerRunRecord, id: string, input: string): void {
    const now = this.now();
    this.insertSteeringReceipt(run, {
      id, sessionId: run.sessionId, kind: "message", objective: input, position: 0,
      status: "completed", lastReason: "steered", createdAt: now, updatedAt: now,
    });
  }

  private insertSteeringReceipt(run: BrokerRunRecord, item: SessionGoal): void {
    this.database.db.prepare(`
      INSERT OR IGNORE INTO native_runtime_message_receipt(session_id,source_message_id,queue_item_id,item,status,run_id,steering_turn_id)
      VALUES (?,?,?,?,'completed',?,(
        SELECT json_extract(payload,'$.turnId') FROM native_runtime_event
        WHERE run_id=? AND json_extract(payload,'$.turnId') IS NOT NULL ORDER BY sequence ASC LIMIT 1
      ))
    `).run(run.sessionId, item.sourceMessageId ?? item.id, item.id, this.steeringReceipt(item, run), run.runId, run.runId);
  }

  claudeSteeringIds(sessionId: string): string[] {
    const rows = this.database.db.prepare(`
      SELECT queue_item_id FROM native_runtime_message_receipt
      WHERE session_id=? AND status='completed' AND json_extract(item, '$.lastReason')='steered' ORDER BY rowid
    `).all(sessionId) as Array<{ queue_item_id: string }>;
    return rows.map(row => row.queue_item_id);
  }

  private readCopilotSteering(sessionId: string): NonNullable<SessionHistoryFacts["copilotSteering"]> {
    const rows = this.database.db.prepare(
      `SELECT receipt.item, receipt.run_id, receipt.steering_turn_id, run.input AS runInput
       FROM native_runtime_message_receipt receipt
       LEFT JOIN native_runtime_run run ON run.run_id = receipt.run_id
       WHERE receipt.session_id = ? AND receipt.status = 'completed'
       ORDER BY json_extract(receipt.item, '$.updatedAt'), receipt.rowid`,
    ).all(sessionId) as NonNullable<SessionHistoryFacts["copilotSteering"]>["rows"];
    return {
      queuedIds: new Set(this.getGoalState(sessionId).queued.map(item => `copilot-steering:${item.id}`)),
      rows,
    };
  }

  finishGoal(sessionId: string, goalId: string, outcome: "completed" | "failed", reason?: string, executedObjective?: string): SessionGoalState {
    return this.updateGoalState(sessionId, (state) => (
      state.active?.id === goalId && (executedObjective === undefined || state.active.objective === executedObjective)
        ? finishActiveSessionGoal(state, outcome, this.now(), reason)
        : state
    ));
  }

  promoteNextItem(sessionId: string): SessionGoalState {
    return this.updateGoalState(sessionId, (state) => promoteNextSessionQueueItem(state, this.now()));
  }

  deferMessageAdmission(sessionId: string, messageId: string): SessionGoalState {
    return this.database.db.transaction(() => {
      const state = this.getGoalState(sessionId);
      const item = state.active;
      if (item?.id !== messageId || item.kind !== "message" || this.activeRun(sessionId)) return state;
      const receipt = this.database.db.prepare(
        "SELECT run_id FROM native_runtime_message_receipt WHERE session_id=? AND queue_item_id=?",
      ).get(sessionId, messageId) as { run_id: string | null } | undefined;
      if (receipt?.run_id) return state;
      const pending = { ...item, status: "queued" as const, updatedAt: this.now() };
      const next = this.updateGoalState(sessionId, () => readSessionGoalState({ goalState: {
        active: null,
        queued: [pending, ...state.queued].map((entry, position) => ({ ...entry, position })),
        history: state.history,
      } }));
      this.database.db.prepare(
        "UPDATE native_runtime_message_receipt SET item=?,status='queued' WHERE session_id=? AND queue_item_id=? AND run_id IS NULL",
      ).run(JSON.stringify(pending), sessionId, messageId);
      return next;
    })();
  }

  queuedMessages(sessionId: string): SessionGoal[] {
    return queuedSessionMessages(this.getGoalState(sessionId));
  }

  listPendingQueueSessionIds(): string[] {
    const rows = this.database.db.prepare(
      "SELECT session_id, payload FROM native_runtime_goal_state",
    ).all() as Array<{ session_id: string; payload: string }>;
    return rows.flatMap((row) => {
      try {
        const state = readSessionGoalState({ goalState: JSON.parse(row.payload) });
        return state.active || state.queued.length > 0 ? [row.session_id] : [];
      } catch {
        return [];
      }
    });
  }

  private updateGoalState(
    sessionId: string,
    update: (state: SessionGoalState) => SessionGoalState,
  ): SessionGoalState {
    const transaction = this.database.db.transaction(() => {
      const next = update(this.getGoalState(sessionId));
      this.database.db.prepare(`
        INSERT INTO native_runtime_goal_state(session_id, payload, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET payload=excluded.payload, updated_at=excluded.updated_at
      `).run(sessionId, JSON.stringify(next), this.now());
      return next;
    });
    return transaction();
  }

  admit(input: {
    sessionId: string;
    agentType: AgentType;
    nativeSessionId: string;
    message: string;
    controller: NativeRuntimeController;
    goalId?: string;
  }): BrokerRunAdmission {
    const create = this.database.db.transaction(() => {
      this.assertEngineThreadRunnable(input.sessionId);
      if (input.goalId && this.database.db.prepare(
        "SELECT 1 FROM native_runtime_message_receipt WHERE session_id=? AND queue_item_id=? AND run_id IS NOT NULL"
      ).get(input.sessionId, input.goalId)) throw new RuntimeSessionError("This message has already been admitted", "SESSION_ALREADY_RUNNING");
      const active = this.database.db.prepare(
        "SELECT run_id FROM native_runtime_run WHERE session_id = ? AND status = 'active'",
      ).get(input.sessionId) as { run_id?: string } | undefined;
      if (active?.run_id) {
        throw new RuntimeSessionError("Session is already running", "SESSION_ALREADY_RUNNING");
      }
      const createdAt = this.now();
      let autoTitle: string | null = null;
      if (input.message.trim()) {
        const title = input.message.slice(0, 60);
        const renamed = this.database.db.prepare(`
          UPDATE native_runtime_session_title
          SET title = ?, auto_title_pending = 0, updated_at = ?
          WHERE session_id = ? AND auto_title_pending = 1
        `).run(title, createdAt, input.sessionId);
        if (renamed.changes > 0) autoTitle = title;
      }
      const run: BrokerRunRecord = {
        sessionId: input.sessionId,
        runId: randomUUID(),
        agentType: input.agentType,
        nativeSessionId: input.nativeSessionId,
        input: input.message,
        permissionMode: this.getPermissionMode(input.sessionId),
        controller: input.controller,
        status: "active",
        nextSequence: 0,
        createdAt,
        terminalAt: null,
        goalId: input.goalId ?? null,
      };
      this.database.db.prepare(`
        INSERT INTO native_runtime_run(
          run_id, session_id, agent_type, native_session_id, input, permission_mode,
          controller, status, next_sequence, created_at, terminal_at, goal_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        run.runId,
        run.sessionId,
        run.agentType,
        run.nativeSessionId,
        run.input,
        run.permissionMode,
        run.controller,
        run.status,
        run.nextSequence,
        run.createdAt,
        run.terminalAt,
        run.goalId,
      );
      this.transitionLock(input.sessionId, "owned-by-customer-agent", null, null);
      if (run.goalId) this.database.db.prepare(
        "UPDATE native_runtime_message_receipt SET status='active',run_id=? WHERE session_id=? AND queue_item_id=?"
      ).run(run.runId, run.sessionId, run.goalId);
      return { run, autoTitle };
    });
    return create();
  }

  appendEvent(runId: string, event: AgentEvent): BrokerRunEvent | null {
    const append = this.database.db.transaction(() => {
      const run = this.getRunById(runId);
      if (!run || run.status !== "active") return null;
      const eventAt = this.now();
      let recordedEvent = event;
      if (isTerminalEvent(event)) {
        const stop = this.database.db.prepare("SELECT stopped_at FROM native_runtime_stop_intent WHERE session_id = ?").get(run.sessionId) as { stopped_at: number } | undefined;
        const nativeDuration = event.durationMs;
        const context = {
          runId,
          durationMs: typeof nativeDuration === "number" && Number.isFinite(nativeDuration) && nativeDuration >= 0
            ? nativeDuration : Math.max(0, eventAt - run.createdAt),
        };
        const classified = createRunResult(event, context);
        // Stop intent alone does not confirm cancellation (e.g. confirmation
        // timeout, startup rejection, transport loss or broker restart).
        const result = event.type === "done" && !!stop && stop.stopped_at >= run.createdAt
          ? createRunResult(event, { ...context, cancelled: true })
          : classified;
        recordedEvent = { ...event, durationMs: result.durationMs, usage: result.usage, result };
        if (recordedEvent.type === "done" && result.status !== "completed") delete recordedEvent.forkPoint;
      }
      const sequence = run.nextSequence + 1;
      this.todoOutbox.append(run.sessionId, runId, sequence, recordedEvent, eventAt,
        () => this.todoContextForRun(run, this.todoOutbox.get(run.sessionId)), run);
      this.database.db.prepare(
        "INSERT INTO native_runtime_event(run_id, sequence, payload, created_at) VALUES (?, ?, ?, ?)",
      ).run(runId, sequence, JSON.stringify(recordedEvent), eventAt);
      this.database.db.prepare(
        "UPDATE native_runtime_run SET next_sequence = ? WHERE run_id = ?",
      ).run(sequence, runId);
      if (recordedEvent.type === "ask_user") {
        this.database.db.prepare(`
          INSERT INTO native_runtime_approval(question_id, run_id, state, created_at, resolved_at)
          VALUES (?, ?, 'pending', ?, NULL)
          ON CONFLICT(question_id) DO NOTHING
        `).run(recordedEvent.questionId, runId, eventAt);
      }
      if (recordedEvent.type === "approval_resolved" && recordedEvent.resolvedQuestion) {
        this.database.db.prepare(`
          INSERT OR IGNORE INTO native_runtime_acp_question(question_id, session_id, input, payload, created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(recordedEvent.questionId, run.sessionId, run.input, JSON.stringify(recordedEvent), eventAt);
      }
      if (isTerminalEvent(recordedEvent)) {
        // Only read the committed prefix. The terminal row can still roll back.
        const finalText = recordedEvent.type === "done" ? recordedEvent.finalText
          : this.readRunEvents(runId, run.nextSequence, 0)
            .flatMap(({ event }) => event.type === "text_chunk" ? [event.text] : []).join("");
        this.database.db.prepare(`
          INSERT OR IGNORE INTO native_runtime_turn_completion(
            run_id, session_id, input, final_text, duration_ms, completed_at, result, final_message_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          run.runId,
          run.sessionId,
          run.input,
          finalText,
          recordedEvent.durationMs,
          eventAt,
          JSON.stringify(recordedEvent.result),
          recordedEvent.type === "done" ? recordedEvent.forkPoint?.messageId ?? null : null,
        );
        if (run.goalId) this.database.db.prepare(
          "UPDATE native_runtime_message_receipt SET status=?,run_id=?,terminal_sequence=?,terminal_event=? WHERE session_id=? AND queue_item_id=?"
        ).run(recordedEvent.result?.status === "cancelled" ? "cancelled" : recordedEvent.type === "done" ? "completed" : recordedEvent.type === "error" && ["NATIVE_ABORTED", "USER_ABORTED", "RUN_CANCELLED"].includes(recordedEvent.code ?? "") ? "cancelled" : "failed",
          run.runId, sequence, JSON.stringify(recordedEvent), run.sessionId, run.goalId);
        this.finalizeRun(run, eventAt);
      }
      return { runId, sequence, event: recordedEvent } satisfies BrokerRunEvent;
    });
    // Reserve the writer before reading the run. In WAL mode, a concurrent
    // commit can invalidate a deferred transaction's snapshot before the insert.
    return append.immediate();
  }

  appendTerminal(runId: string, event: RunTerminalEvent): BrokerRunEvent | null {
    const current = this.getRunById(runId);
    if (!current || current.status !== "active") return null;
    return this.appendEvent(runId, event);
  }

  getSnapshot(sessionId: string, afterSequence = 0): NativeRuntimeBrokerSnapshot {
    const projection = this.projection(sessionId, afterSequence);
    return {
      sessionId,
      runId: projection.run?.runId ?? null,
      ...(projection.run?.goalId ? { queueItemId: projection.run.goalId } : {}),
      snapshotRevision: projection.run?.nextSequence ?? 0,
      events: projection.events,
      controller: projection.run?.status === "active" ? projection.run.controller : null,
      manuallyStopped: !!this.database.db.prepare("SELECT 1 FROM native_runtime_stop_intent WHERE session_id=?").get(sessionId),
    };
  }

  /** Source-correlated history; a later turn must not hide this message's result. */
  messageSnapshot(sessionId: string, sourceMessageId: string, afterSequence = 0, queueItemId?: string) {
    const state = this.getGoalState(sessionId);
    const receipt = this.database.db.prepare(
      "SELECT * FROM native_runtime_message_receipt WHERE session_id=? AND source_message_id=?"
    ).get(sessionId, sourceMessageId) as { item: string; status: import("@agent/core").SessionGoal["status"]; queue_item_id: string;
      run_id: string | null; terminal_sequence: number | null; terminal_event: string | null } | undefined;
    const item = [state.active, ...state.queued, ...state.history].find(entry => entry?.sourceMessageId === sourceMessageId)
      ?? (receipt ? { ...JSON.parse(receipt.item), status: receipt.status } as import("@agent/core").SessionGoal : null);
    const itemId = item?.id ?? queueItemId;
    const row = itemId ? this.database.db.prepare(
      "SELECT run_id, status, next_sequence FROM native_runtime_run WHERE session_id=? AND goal_id=? ORDER BY created_at DESC LIMIT 1"
    ).get(sessionId, itemId) as Pick<StoredRunRow, "run_id" | "status" | "next_sequence"> | undefined : undefined;
    const events = row ? this.readRunEvents(row.run_id, row.next_sequence, afterSequence) : [];
    if (receipt?.terminal_event && receipt.run_id && receipt.terminal_sequence && receipt.terminal_sequence > afterSequence
      && !events.some(event => event.sequence === receipt.terminal_sequence)) {
      const terminal = parseAgentEvent(receipt.terminal_event);
      if (terminal) events.push({ runId: receipt.run_id, sequence: receipt.terminal_sequence, event: terminal });
    }
    return { item, runId: row?.run_id ?? receipt?.run_id ?? null, runStatus: row?.status ?? (receipt?.terminal_event ? "terminal" : null), events };
  }

  recordStopIntent(sessionId: string): void {
    this.database.db.prepare("INSERT INTO native_runtime_stop_intent(session_id,stopped_at) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET stopped_at=excluded.stopped_at").run(sessionId, this.now());
  }
  clearStopIntent(sessionId: string): void {
    this.database.db.prepare("DELETE FROM native_runtime_stop_intent WHERE session_id=?").run(sessionId);
  }

  memoryRun(sessionId: string, runId: string) {
    const run = this.getRunById(runId);
    if (!run || run.sessionId !== sessionId || run.status !== "terminal") return null;
    return { run, events: this.readRunEvents(run.runId, run.nextSequence, 0) };
  }

  projection(sessionId: string, afterSequence = 0): SnapshotProjection {
    const run = this.getLatestRetainedRun(sessionId);
    if (!run) return { run: null, events: [] };
    return { run, events: this.readRunEvents(run.runId, run.nextSequence, afterSequence) };
  }

  private readRunEvents(runId: string, through: number, after: number): BrokerRunEvent[] {
    const events = this.runEvents.read(runId, after, through, cursor => this.database.db.prepare(`
      SELECT sequence, payload FROM native_runtime_event
      WHERE run_id = ? AND sequence > ? AND sequence <= ? ORDER BY sequence ASC
    `).iterate(runId, cursor, through) as Iterable<{ sequence: number; payload: string }>);
    return events.filter(({ event }) => event.type !== "ask_user" || this.isApprovalVisible(event.questionId));
  }

  claimApproval(questionId: string): BrokerRunRecord | null {
    const claim = this.database.db.transaction(() => {
      const row = this.database.db.prepare(`
        SELECT approval.run_id
        FROM native_runtime_approval approval
        JOIN native_runtime_run run ON run.run_id = approval.run_id
        WHERE approval.question_id = ? AND approval.state = 'pending' AND run.status = 'active'
      `).get(questionId) as { run_id?: string } | undefined;
      if (!row?.run_id) return null;
      const changed = this.database.db.prepare(`
        UPDATE native_runtime_approval SET state = 'claimed'
        WHERE question_id = ? AND state = 'pending'
      `).run(questionId).changes;
      return changed === 1 ? this.getRunById(row.run_id) : null;
    });
    return claim();
  }

  resolveApproval(questionId: string): BrokerRunEvent | null {
    const runId = this.database.db.transaction(() => {
      const row = this.database.db.prepare(`
        SELECT run_id FROM native_runtime_approval
        WHERE question_id = ? AND state IN ('pending', 'claimed')
      `).get(questionId) as { run_id?: string } | undefined;
      if (!row?.run_id) return null;
      const changed = this.database.db.prepare(`
        UPDATE native_runtime_approval SET state = 'resolved', resolved_at = ?
        WHERE question_id = ? AND state IN ('pending', 'claimed')
      `).run(this.now(), questionId).changes;
      return changed === 1 ? row.run_id : null;
    })();
    return runId
      ? this.appendEvent(runId, { type: "approval_resolved", questionId })
      : null;
  }

  restoreApproval(questionId: string): void {
    this.database.db.prepare(`
      UPDATE native_runtime_approval SET state = 'pending', resolved_at = NULL
      WHERE question_id = ? AND state = 'claimed'
    `).run(questionId);
  }

  changeController(sessionId: string, controller: NativeRuntimeController): NativeRuntimeBrokerSnapshot {
    this.database.db.prepare(`
      UPDATE native_runtime_run SET controller = ? WHERE session_id = ? AND status = 'active'
    `).run(controller, sessionId);
    return this.getSnapshot(sessionId);
  }

  activeRun(sessionId: string): BrokerRunRecord | null {
    const row = this.database.db.prepare(
      "SELECT * FROM native_runtime_run WHERE session_id = ? AND status = 'active'",
    ).get(sessionId) as StoredRunRow | undefined;
    return row ? toRunRecord(row) : null;
  }

  hasActiveRuns(): boolean {
    const row = this.database.db.prepare(
      "SELECT 1 AS active FROM native_runtime_run WHERE status = 'active' LIMIT 1",
    ).get() as { active?: number } | undefined;
    return row?.active === 1;
  }

  sessionRunActivity(sessionId: string): { runId: string; active: boolean; updated: string } | null {
    const row = this.database.db.prepare(
      "SELECT run_id, status, created_at, terminal_at FROM native_runtime_run WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(sessionId) as { run_id: string; status: string; created_at: number; terminal_at: number | null } | undefined;
    return row ? { runId: row.run_id, active: row.status === "active", updated: new Date(row.terminal_at ?? row.created_at).toISOString() } : null;
  }

  sessionIdForRun(runId: string): string | null {
    return this.getRunById(runId)?.sessionId ?? null;
  }

  recordExplicitExternalOwnership(sessionId: string): void {
    if (this.activeRun(sessionId)) return;
    this.transitionLock(sessionId, "owned-externally", "occupied", this.now());
  }

  observeDiscovery(sessionId: string, externallyOccupied: boolean): BrokerLockRecord {
    if (this.activeRun(sessionId)) {
      return this.transitionLock(sessionId, "owned-by-customer-agent", null, null);
    }
    const lock = this.getLock(sessionId);
    const nextSample = externallyOccupied ? "occupied" : "clean";
    const now = this.now();
    if (lock.sampleState === nextSample && lock.sampleAt !== null && now - lock.sampleAt >= EXTERNAL_OBSERVATION_DEBOUNCE_MS) {
      const nextOccupancy: SessionOccupancy = externallyOccupied ? "owned-externally" : "available";
      return this.transitionLock(sessionId, nextOccupancy, nextSample, now);
    }
    // Keep the first timestamp while the sample agrees. Frequent polling must
    // not postpone confirmation forever; only a changed sample starts a new window.
    const sampleAt = lock.sampleState === nextSample && lock.sampleAt !== null ? lock.sampleAt : now;
    this.database.db.prepare(`
      INSERT INTO native_runtime_lock(session_id, occupancy, revision, sample_state, sample_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET sample_state=excluded.sample_state, sample_at=excluded.sample_at, updated_at=excluded.updated_at
    `).run(sessionId, lock.occupancy, lock.revision, nextSample, sampleAt, now);
    return { ...lock, sampleState: nextSample, sampleAt };
  }

  readSummaryFacts(summary: UnifiedSessionSummary, includeQueue: boolean): SessionSummaryFacts {
    const observed = summary.occupancy === "owned-externally";
    const lock = this.observeDiscovery(summary.id, observed);
    const policy = this.getPermissionMode(summary.id);
    const active = this.activeRun(summary.id);
    const occupancy = active ? "owned-by-customer-agent" : lock.occupancy;
    const completion = this.latestCompletion.get(summary.id) as {
      completed_at: number; result: string | null; terminal_event: string | null;
    } | undefined;
    return {
      lockRevision: lock.revision, occupancy, active, policy, completion,
      title: this.getDisplayTitle(summary.id),
      goalState: includeQueue ? this.getGoalState(summary.id) : undefined,
    };
  }

  assertEngineThreadRunnable(sessionId: string): void {
    const key = this.engineSwitch.records.threadOfSession(sessionId) ?? `engine-thread:${sessionId}`;
    if (this.engineSwitch.isLocked(key)) throw new RuntimeSessionError("会话正在切换引擎，请稍后重试", "STALE_THREAD");
    const thread = this.engineSwitch.threads.get(key);
    if (thread && thread.currentSessionId !== sessionId) {
      throw new RuntimeSessionError("此线程已切换到另一个引擎，请从当前会话继续", "STALE_THREAD");
    }
  }

  threadHandoffs(sessionId: string): { summaryText: string }[] {
    const threadKey = this.engineSwitch.records.threadOfSession(sessionId);
    return threadKey ? this.engineSwitch.handoffs.summariesForThread(threadKey) : [];
  }

  readHistoryFacts(detail: UnifiedSessionDetail, options: SessionProjectionOptions): SessionHistoryFacts {
    const fork = supportsContextFork(detail.agentType) ? this.forkHandoffForSession(detail.id) : null;
    const handoffs = this.threadHandoffs(detail.id);
    if (fork) handoffs.push(fork);
    const projection = this.projection(detail.id);
    const mergeProjection = options.mergeProjection ?? true;
    const storedCompletions = this.database.db.prepare(`
      SELECT run_id, session_id, input, final_text, duration_ms, completed_at, result, final_message_id
      FROM native_runtime_turn_completion
      WHERE session_id = ?
      ORDER BY completed_at ASC, run_id ASC
    `).all(detail.id) as StoredTurnCompletionRow[];
    // VS Code owns Copilot execution across gateway restarts. Losing this
    // observer cannot turn its still-live/native-completed turn into a failure.
    const interruptedCopilotRuns = detail.agentType === "copilot" ? new Set((this.database.db.prepare(`
      SELECT run.run_id FROM native_runtime_run run
      WHERE run.session_id = ? AND EXISTS (
        SELECT 1 FROM native_runtime_event event WHERE event.run_id = run.run_id
          AND json_extract(event.payload, '$.type') = 'error'
          AND json_extract(event.payload, '$.message') = ?
      )
    `).all(detail.id, BROKER_RESTART_MESSAGE) as Array<{ run_id: string }>).map(row => row.run_id)) : null;
    const harnessInputReceipt = detail.agentType === "deepseek-harness" && mergeProjection && projection.run?.goalId
      ? this.database.db.prepare(`
        SELECT source_message_id FROM native_runtime_message_receipt
        WHERE session_id = ? AND queue_item_id = ? AND run_id = ?
      `).get(detail.id, projection.run.goalId, projection.run.runId) as { source_message_id: string } | undefined
      : undefined;
    return {
      fork, handoffs, projection, storedCompletions, interruptedCopilotRuns,
      acpQuestions: options.windowed ? [] : this.readAcpQuestions(detail.id),
      harnessInputSourceId: harnessInputReceipt?.source_message_id,
      copilotSteering: detail.agentType === "copilot" ? this.readCopilotSteering(detail.id) : null,
    };
  }

  private readAcpQuestions(sessionId: string) {
    const rows = this.database.db.prepare(`
      SELECT input, payload
      FROM native_runtime_acp_question
      WHERE session_id = ?
      ORDER BY created_at, rowid
    `).all(sessionId) as Array<{ input: string; payload: string }>;
    return rows;
  }

  private getRunById(runId: string): BrokerRunRecord | null {
    const row = this.database.db.prepare(
      "SELECT * FROM native_runtime_run WHERE run_id = ?",
    ).get(runId) as StoredRunRow | undefined;
    return row ? toRunRecord(row) : null;
  }

  private getLatestRetainedRun(sessionId: string): BrokerRunRecord | null {
    const row = this.database.db.prepare(`
      SELECT * FROM native_runtime_run
      WHERE session_id = ? AND (status = 'active' OR terminal_at >= ?)
      ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, created_at DESC LIMIT 1
    `).get(sessionId, this.now() - TERMINAL_RETENTION_MS) as StoredRunRow | undefined;
    return row ? toRunRecord(row) : null;
  }

  private isApprovalVisible(questionId: string): boolean {
    const row = this.database.db.prepare(
      "SELECT state FROM native_runtime_approval WHERE question_id = ?",
    ).get(questionId) as { state?: string } | undefined;
    return row?.state === "pending" || row?.state === "claimed";
  }

  private finalizeRun(run: BrokerRunRecord, terminalAt: number): void {
    this.database.db.prepare(`
      UPDATE native_runtime_run SET status = 'terminal', terminal_at = ? WHERE run_id = ?
    `).run(terminalAt, run.runId);
    this.database.db.prepare(`
      UPDATE native_runtime_approval SET state = 'resolved', resolved_at = ?
      WHERE run_id = ? AND state IN ('pending', 'claimed')
    `).run(terminalAt, run.runId);
    this.transitionLock(run.sessionId, "available", null, null);
  }

  private getLock(sessionId: string): BrokerLockRecord {
    const row = this.database.db.prepare(
      "SELECT * FROM native_runtime_lock WHERE session_id = ?",
    ).get(sessionId) as StoredLockRow | undefined;
    return row ? {
      sessionId: row.session_id,
      occupancy: row.occupancy,
      revision: row.revision,
      sampleState: row.sample_state,
      sampleAt: row.sample_at,
    } : {
      sessionId,
      occupancy: "available",
      revision: 0,
      sampleState: null,
      sampleAt: null,
    };
  }

  private transitionLock(
    sessionId: string,
    occupancy: SessionOccupancy,
    sampleState: "occupied" | "clean" | null,
    sampleAt: number | null,
  ): BrokerLockRecord {
    const previous = this.getLock(sessionId);
    const revision = previous.occupancy === occupancy ? previous.revision : previous.revision + 1;
    const now = this.now();
    this.database.db.prepare(`
      INSERT INTO native_runtime_lock(session_id, occupancy, revision, sample_state, sample_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        occupancy=excluded.occupancy,
        revision=excluded.revision,
        sample_state=excluded.sample_state,
        sample_at=excluded.sample_at,
        updated_at=excluded.updated_at
    `).run(sessionId, occupancy, revision, sampleState, sampleAt, now);
    return { sessionId, occupancy, revision, sampleState, sampleAt };
  }

  private pruneExpiredTerminals(): void {
    const cutoff = this.now() - TERMINAL_RETENTION_MS;
    const oldRuns = this.database.db.prepare(
      "SELECT run_id FROM native_runtime_run WHERE status = 'terminal' AND terminal_at < ?",
    ).all(cutoff) as Array<{ run_id: string }>;
    const prune = this.database.db.transaction(() => {
      for (const row of oldRuns) {
        this.database.db.prepare("DELETE FROM native_runtime_event WHERE run_id = ?").run(row.run_id);
        this.database.db.prepare("DELETE FROM native_runtime_approval WHERE run_id = ?").run(row.run_id);
        this.database.db.prepare("DELETE FROM native_runtime_run WHERE run_id = ?").run(row.run_id);
      }
    });
    prune();
    for (const row of oldRuns) this.runEvents.delete(row.run_id);
  }
}

function toRunRecord(row: StoredRunRow): BrokerRunRecord {
  return {
    sessionId: row.session_id,
    runId: row.run_id,
    agentType: row.agent_type,
    nativeSessionId: row.native_session_id,
    input: row.input,
    permissionMode: normalizeToolPermissionMode(row.permission_mode),
    controller: row.controller,
    status: row.status,
    nextSequence: row.next_sequence,
    createdAt: row.created_at,
    terminalAt: row.terminal_at,
    goalId: row.goal_id ?? null,
  };
}

function toImportedWorkspace(row: StoredImportedWorkspaceRow): ImportedAgentWorkspace {
  return {
    workspaceId: row.workspace_id,
    agentType: row.agent_type,
    normalizedPath: row.normalized_path,
    name: row.name,
    createdAt: row.created_at,
  };
}

/** Link the accepted Harness input to its durable queue receipt, including across reloads. */
