import { runtimeMcpExpectedTools, runtimeMcpServerName } from "../execution/runtime-tool-injection.js";
import type { SessionForkPoint } from "@agent/core";
import { completedForkMessageIndex } from "../session/session-fork-point.js";
import { ComposerPredictions } from "../execution/composer-predictions.js";
import { logGlobal } from "@agent/core";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { open, readFile, readdir, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import { resolveNativeCliCommand } from "../transport/native-cli-command.js";
import {
  deleteSession as deleteClaudeSession,
  forkSession as forkClaudeSession,
  getSessionInfo,
  getSessionMessages,
  getSubagentMessages,
  listSessions,
  listSubagents,
  query,
  renameSession as renameClaudeSession,
  type CanUseTool,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKSessionInfo,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  buildSessionQueryIndex,
  computeSessionHistoryRevision,
  normalizeToolPermissionMode,
  type AgentEvent,
  type Message,
  type SessionHistoryQuery,
  type SessionQueryIndex,
  type ToolPermissionMode,
} from "@agent/core";
import { AsyncEventQueue } from "../transport/async-event-queue.js";
import { filePromptParts, stagePromptFiles } from "../attachments/prompt-file-attachments.js";
import { buildNativeHistoryPage, nativeHistorySkeleton, nativeHistoryWindow, selectNativeHistoryRange } from "../session/native-history-paging.js";
import { listOpenSessionFiles } from "../transport/native-processes.js";
import { encodeUnifiedSessionId } from "../session/session-id.js";
import { decodeOffsetCursor, encodeOffsetCursor, paginateByOffset, workspacePageSize } from "../workspace/agent-workspace-index.js";
import type {
  AgentRuntimeAdapter,
  AgentWorkspace,
  CreateRuntimeSessionOptions,
  RuntimeHealth,
  RuntimeModelInfo,
  RuntimeQuestionAnswer,
  RuntimeRunOptions,
  UnifiedSessionDetail,
  UnifiedSessionSummary,
  WorkspacePage,
  WorkspaceQuery,
  WorkspaceSessionQuery,
} from "../types.js";
import { RuntimeSessionError } from "../types.js";
import {
  TRANSCRIPT_CWD_SCAN_LIMIT,
  TRANSCRIPT_SCAN_CHUNK_SIZE,
  transcriptStamp,
  cwdFromTranscriptLine,
  parseTranscriptEntries,
  readTranscriptChunk,
  readWholeTranscript,
} from "./claude-transcript.js";
import { type ClaudeSubagentMetadata, ClaudeSubagentTracker } from "./claude-subagent-tracker.js";
import { classifyClaudePermission, requiresClaudeApproval } from "./claude-permissions.js";
import { claudeUserMessage, claudeHistoryToMessages } from "./claude-messages.js";
import {
  claudeSdkMessageToEvents,
  claudeContextUsageEvent,
  claudeResultMetadata,
  claudeResultToEvent,
  parentToolUseId,
} from "./claude-events.js";
export { ClaudeSubagentTracker } from "./claude-subagent-tracker.js";
export { classifyClaudePermission, requiresClaudeApproval } from "./claude-permissions.js";
export { claudeHistoryToMessages } from "./claude-messages.js";
export { claudeSdkMessageToEvents } from "./claude-events.js";

const execFileAsync = promisify(execFile);
const PAGE_SIZE = 200;
const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// The Agent SDK only exposes supportedModels() on a live Query, so the picker
// falls back to these stable aliases; explicit ids from settings profiles are
// passed through untouched.
const CLAUDE_MODEL_ALIASES: RuntimeModelInfo[] = [
  { id: "sonnet", displayName: "Claude Sonnet（均衡）", reasoningEfforts: ["low", "medium", "high", "xhigh"] },
  { id: "opus", displayName: "Claude Opus（最强）", reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
  { id: "haiku", displayName: "Claude Haiku（最快）", reasoningEfforts: ["low", "medium", "high"] },
];

interface PendingPermission {
  nativeSessionId: string;
  input: Record<string, unknown>;
  suggestions?: Parameters<CanUseTool>[2]["suggestions"];
  resolve: (result: PermissionResult) => void;
}

interface ClaudeAgentRecord {
  sessionId?: string;
  state?: string;
  status?: string;
}

/**
 * Stamp-validated transcript conversion used by native history paging. The
 * transcript is append-only JSONL, so a growing file is continued from the
 * last consumed byte instead of re-reading the whole conversation.
 */
interface ClaudePagerState {
  path: string;
  ino: number;
  consumedBytes: number;
  /** Undecoded remainder after the last complete line. */
  tail: string;
  fileStamp: string;
  messages: Message[];
  /** Subagent recovery is expensive; cache it until parent or child transcripts change. */
  events?: AgentEvent[];
  eventsStamp?: string;
}

export class ClaudeRuntimeAdapter implements AgentRuntimeAdapter {
  readonly agentType = "claude-code" as const;
  private readonly sessionRoot: string;
  private contextUsageRequestIndex = 0;
  private readonly drafts = new Map<string, UnifiedSessionSummary>();
  private readonly todoMcpBySession = new Map<string, NonNullable<RuntimeRunOptions["todoMcp"]>>();
  private readonly workspaces = new Map<string, AgentWorkspace>();
  private readonly ownedSessions = new Set<string>();
  private readonly activeQueries = new Map<string, Query>();
  private readonly predictions = new ComposerPredictions();
  private readonly activeInputs = new Map<string, AsyncEventQueue<SDKUserMessage>>();
  // The SDK returns priority inputs as ordinary user rows. Correlate by UUID,
  // never by prompt text (which may be identical across unrelated turns).
  private readonly steeringIds = new Map<string, Set<string>>();
  private readonly readSteeringIds?: (sessionId: string) => string[];
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly abortedSessions = new Set<string>();
  /** Transcript file paths are stable; the raw scan to find them is not free. */
  private readonly sessionPaths = new Map<string, string>();
  /**
   * listSessions scans transcript contents for titles/prompts — too costly to
   * repeat on every history refresh. Cached entries are validated against the
   * transcript file's mtime+size, so appends still force a re-scan.
   */
  private readonly sessionInfoCache = new Map<string, { info: SDKSessionInfo; stamp: string }>();
  /**
   * Occupancy detection spawns `lsof` and `claude agents` (~170ms combined);
   * cache the raw external set briefly. ownedSessions is applied fresh per call.
   */
  private occupancyCache: { at: number; raw: Set<string> } | null = null;
  private readonly occupancyTtlMs: number;
  private readonly pagerStates = new Map<string, ClaudePagerState>();

  constructor(options: { sessionRoot?: string; occupancyTtlMs?: number; steeringIds?: (sessionId: string) => string[] } = {}) {
    this.sessionRoot = options.sessionRoot ?? join(homedir(), ".claude", "projects");
    this.occupancyTtlMs = options.occupancyTtlMs ?? 1_000;
    this.readSteeringIds = options.steeringIds;
  }

  private sessionSteeringIds(id: string): Set<string> {
    const known = this.steeringIds.get(id);
    if (known) return known;
    const ids = new Set(this.readSteeringIds?.(encodeUnifiedSessionId(this.agentType, id)));
    this.steeringIds.set(id, ids);
    if (this.steeringIds.size > 32) this.steeringIds.delete(this.steeringIds.keys().next().value!);
    return ids;
  }

  async health(): Promise<RuntimeHealth> {
    try {
      const { stdout } = await runClaudeCli(["--version"]);
      return {
        agentType: this.agentType,
        available: true,
        label: "Claude Code",
        version: stdout.trim(),
        capabilities: await this.getCapabilities(),
      };
    } catch (error) {
      return {
        agentType: this.agentType,
        available: false,
        label: "Claude Code",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Stable model aliases; explicit ids from settings profiles are passed through by the caller. */
  async listModels(): Promise<RuntimeModelInfo[]> {
    return CLAUDE_MODEL_ALIASES;
  }

  async discoverSessions(): Promise<UnifiedSessionSummary[]> {
    const [sessions, occupiedIds] = await Promise.all([
      this.listAllSessions(),
      this.externalOccupancy(),
    ]);
    const discovered = await Promise.all(sessions.map(async (session) => {
      const summary = await this.toSummary(session, occupiedIds);
      const draft = this.drafts.get(session.sessionId);
      if (!draft) return summary;
      this.drafts.delete(session.sessionId);
      return mergeClaudeDraftContext(summary, draft);
    }));
    const discoveredIds = new Set(discovered.map((session) => session.nativeSessionId));
    for (const draft of this.drafts.values()) {
      if (!discoveredIds.has(draft.nativeSessionId)) discovered.push(draft);
    }
    return discovered;
  }

  async listWorkspaces(query: WorkspaceQuery = {}): Promise<WorkspacePage<AgentWorkspace>> {
    const sessions = await this.listAllSessions();
    const workspaces: AgentWorkspace[] = [];
    const seen = new Set<string>();
    for (const session of sessions) {
      const cwd = session.cwd?.trim() || await this.readSessionCwd(session.sessionId);
      if (!cwd) continue;
      const workspaceId = claudeWorkspaceId(cwd);
      if (seen.has(workspaceId)) continue;
      seen.add(workspaceId);
      const workspace: AgentWorkspace = {
        agentType: this.agentType,
        workspaceId,
        name: basename(cwd) || cwd,
        roots: [cwd],
        order: workspaces.length,
        updatedAt: new Date(session.lastModified).toISOString(),
        source: "derived",
      };
      this.workspaces.set(workspaceId, workspace);
      workspaces.push(workspace);
    }
    return paginateByOffset(workspaces, query, workspaces[0]?.updatedAt ?? null);
  }

  async listWorkspaceSessions(
    workspaceId: string,
    query: WorkspaceSessionQuery = {},
  ): Promise<WorkspacePage<UnifiedSessionSummary>> {
    let workspace = this.workspaces.get(workspaceId);
    if (!workspace) {
      let cursor: string | null = null;
      do {
        const page = await this.listWorkspaces({ cursor, limit: 200, refresh: true });
        workspace = page.data.find((candidate) => candidate.workspaceId === workspaceId);
        cursor = page.nextCursor;
      } while (!workspace && cursor);
    }
    const cwd = workspace?.roots[0];
    if (!cwd) throw new RuntimeSessionError(`Claude Code workspace not found: ${workspaceId}`, "SESSION_NOT_FOUND");
    const page = await this.listWorkspaceSessionsByPath(cwd, query);
    return { ...page, watermark: page.watermark ?? workspace?.updatedAt ?? null };
  }

  async listWorkspaceSessionsByPath(
    cwd: string,
    query: WorkspaceSessionQuery = {},
  ): Promise<WorkspacePage<UnifiedSessionSummary>> {
    const limit = workspacePageSize(query.limit);
    const offset = decodeOffsetCursor(query.cursor);
    const [sessions, occupiedIds] = await Promise.all([
      listSessions({ dir: cwd, limit, offset }),
      this.externalOccupancy(),
    ]);
    const data = await Promise.all(sessions.map((session) => this.toSummary(session, occupiedIds)));
    return {
      data,
      nextCursor: sessions.length === limit ? encodeOffsetCursor(offset + sessions.length) : null,
      watermark: data[0]?.updated ?? null,
    };
  }

  async getSession(nativeSessionId: string): Promise<UnifiedSessionDetail> {
    const draft = this.drafts.get(nativeSessionId);
    const [session, history, occupiedIds] = await Promise.all([
      this.findSession(nativeSessionId),
      getSessionMessages(nativeSessionId).catch(() => []),
      this.externalOccupancy(),
    ]);
    if (!session && !draft) {
      throw new RuntimeSessionError(`Claude Code session not found: ${nativeSessionId}`, "SESSION_NOT_FOUND");
    }
    const summary = session
      ? mergeClaudeDraftContext(await this.toSummary(session, occupiedIds), draft)
      : draft!;
    const messages = claudeHistoryToMessages(history, true, this.sessionSteeringIds(nativeSessionId));
    const events = await this.recoverSubagentActivities(nativeSessionId, summary.cwd, messages);
    return {
      ...summary,
      messages,
      events,
    };
  }

  async getSessionWatchPath(nativeSessionId: string): Promise<string | null> {
    return this.findSessionPath(nativeSessionId);
  }

  /**
   * Source-paginated history over the session transcript.
   *
   * The ordinal space counts visible user/assistant messages of the converted
   * transcript — the same conversion the full read serves, so cursors,
   * historyIds and anchors stay consistent across pages and with the query
   * index. Tool results ride along with their assistant carrier and never
   * consume an ordinal.
   */
  async getSessionPaged(nativeSessionId: string, query: SessionHistoryQuery): Promise<UnifiedSessionDetail> {
    const draft = this.drafts.get(nativeSessionId);
    const [session, occupiedIds] = await Promise.all([
      this.findSession(nativeSessionId),
      this.externalOccupancy(),
    ]);
    if (!session && !draft) {
      throw new RuntimeSessionError(`Claude Code session not found: ${nativeSessionId}`, "SESSION_NOT_FOUND");
    }
    const summary = session
      ? mergeClaudeDraftContext(await this.toSummary(session, occupiedIds), draft)
      : draft!;
    const messages = await this.loadTranscriptMessages(nativeSessionId) ?? [];
    const revision = computeSessionHistoryRevision(messages);
    if (query.view === "trace" && query.revision && query.revision !== revision) {
      throw new RuntimeSessionError("Session history changed; reload the core page", "STALE_SESSION_ANCHOR");
    }
    const skeleton = nativeHistorySkeleton(messages);
    const skeletonMessages = skeleton.map((index) => messages[index]);
    const { start: pageStart, end, kind } = selectNativeHistoryRange(skeletonMessages, query, revision);
    let start = pageStart;
    // Tail projection consumes the entire retained run. Include its earlier
    // output so the broker doesn't replay that prefix after a clarification.
    if (end === skeleton.length && !query.after) {
      while (start > 0 && skeletonMessages[start]?.name?.startsWith("__native_steered:")) {
        do { start--; } while (start > 0 && skeletonMessages[start].role !== "user");
      }
    }
    const page = buildNativeHistoryPage(
      messages,
      skeleton,
      start,
      end,
      await this.pagerEvents(nativeSessionId, summary.cwd, messages),
    );
    return {
      ...summary,
      messages: page.messages,
      events: page.events,
      history: nativeHistoryWindow(start, end, skeleton.length, kind, revision, query.view ?? "legacy-full"),
    };
  }

  /** Query index over the transcript's visible messages (same ordinal space as getSessionPaged). */
  async getQueryIndex(nativeSessionId: string): Promise<SessionQueryIndex | null> {
    const messages = await this.loadTranscriptMessages(nativeSessionId).catch(() => null) ?? [];
    return buildSessionQueryIndex(encodeUnifiedSessionId(this.agentType, nativeSessionId), messages);
  }

  async fork(nativeSessionId: string, point?: SessionForkPoint): Promise<UnifiedSessionSummary> {
    if (!point && this.activeQueries.has(nativeSessionId)) {
      throw new RuntimeSessionError("Claude Code session is currently running", "SESSION_OCCUPIED");
    }
    const detail = await this.getSession(nativeSessionId);
    if (!point && detail.occupancy === "owned-externally") {
      throw new RuntimeSessionError("Claude Code session is open in another client", "SESSION_OCCUPIED");
    }
    if (point) {
      if (!point.messageId) throw new RuntimeSessionError("Claude Fork 需要消息 ID", "INVALID_SESSION_ID");
      completedForkMessageIndex(detail.messages, point.messageId, detail.status === "running");
    }
    const draft = this.drafts.get(nativeSessionId);
    const dirOptions = detail.cwd ? { dir: detail.cwd } : undefined;
    if (draft && !(await this.findSessionPath(nativeSessionId))) {
      // A draft has no transcript to fork yet; clone the draft locally.
      return this.create({ title: `${detail.title}（副本）`, cwd: detail.cwd, projectId: detail.projectId });
    }
    let forkedSessionId: string;
    try {
      const result = await forkClaudeSession(nativeSessionId, {
        ...dirOptions,
        ...(point ? { upToMessageId: point.messageId } : {}),
        title: `${detail.title}（副本）`,
      });
      forkedSessionId = result.sessionId;
    } catch (error) {
      throw new RuntimeSessionError(
        `Unable to fork Claude Code session: ${error instanceof Error ? error.message : String(error)}`,
        "NATIVE_PROTOCOL_ERROR",
      );
    }
    const now = new Date().toISOString();
    return {
      id: encodeUnifiedSessionId(this.agentType, forkedSessionId),
      agentType: this.agentType,
      nativeSessionId: forkedSessionId,
      title: `${detail.title}（副本）`,
      cwd: detail.cwd,
      projectId: detail.projectId,
      created: now,
      updated: now,
      status: "idle",
      occupancy: "available",
      sourceLabel: "Claude Code SDK",
      canResume: true,
      canDelete: true,
    };
  }

  async renameSession(nativeSessionId: string, title: string): Promise<void> {
    const trimmed = title.trim();
    if (!trimmed) {
      throw new RuntimeSessionError("Session title cannot be empty", "INVALID_SESSION_ID");
    }
    if (this.drafts.has(nativeSessionId)) {
      const draft = this.drafts.get(nativeSessionId)!;
      this.drafts.set(nativeSessionId, { ...draft, title: trimmed });
      return;
    }
    const dirOptions = await this.sessionDirOptions(nativeSessionId);
    try {
      await renameClaudeSession(nativeSessionId, trimmed, dirOptions);
    } catch (error) {
      throw new RuntimeSessionError(
        `Unable to rename Claude Code session: ${error instanceof Error ? error.message : String(error)}`,
        "NATIVE_PROTOCOL_ERROR",
      );
    }
    this.sessionInfoCache.delete(nativeSessionId);
  }

  async delete(nativeSessionId: string): Promise<void> {
    if (this.activeQueries.has(nativeSessionId)) {
      throw new RuntimeSessionError("Claude Code session is currently running", "SESSION_OCCUPIED");
    }
    this.predictions.clear(nativeSessionId);
    const dirOptions = await this.sessionDirOptions(nativeSessionId);
    try {
      await deleteClaudeSession(nativeSessionId, dirOptions);
    } catch (error) {
      throw new RuntimeSessionError(
        `Unable to delete Claude Code session: ${error instanceof Error ? error.message : String(error)}`,
        "NATIVE_PROTOCOL_ERROR",
      );
    }
    this.drafts.delete(nativeSessionId);
    this.todoMcpBySession.delete(nativeSessionId);
    this.sessionPaths.delete(nativeSessionId);
    this.sessionInfoCache.delete(nativeSessionId);
    this.pagerStates.delete(nativeSessionId);
  }

  async create(options: CreateRuntimeSessionOptions): Promise<UnifiedSessionSummary> {
    const nativeSessionId = crypto.randomUUID();
    const now = new Date().toISOString();
    const summary: UnifiedSessionSummary = {
      id: encodeUnifiedSessionId(this.agentType, nativeSessionId),
      agentType: this.agentType,
      nativeSessionId,
      title: options.title,
      cwd: options.cwd,
      projectId: options.projectId,
      created: now,
      updated: now,
      status: "idle",
      occupancy: "available",
      sourceLabel: "Claude Code SDK",
      canResume: true,
      canDelete: true,
    };
    this.drafts.set(nativeSessionId, summary);
    if (options.todoMcp) this.todoMcpBySession.set(nativeSessionId, structuredClone(options.todoMcp));
    return summary;
  }

  restoreDraft(summary: UnifiedSessionSummary): void {
    if (
      summary.agentType !== this.agentType
      || !CLAUDE_SESSION_ID.test(summary.nativeSessionId)
      || summary.id !== encodeUnifiedSessionId(this.agentType, summary.nativeSessionId)
      || !summary.cwd.trim()
    ) return;
    this.drafts.set(summary.nativeSessionId, { ...summary });
  }

  requestComposerPrediction(nativeSessionId: string, turnId: string): Promise<string | null> {
    return this.predictions.request(nativeSessionId, turnId);
  }

  async *run(
    nativeSessionId: string,
    input: string,
    images?: string[],
    _agentIds?: string[],
    _agentName?: string,
    runOptions?: RuntimeRunOptions,
  ): AsyncIterable<AgentEvent> {
    if (this.activeQueries.has(nativeSessionId)) {
      throw new RuntimeSessionError("Claude Code session is already running", "SESSION_ALREADY_RUNNING");
    }
    this.predictions.clear(nativeSessionId);
    const detail = await this.getSession(nativeSessionId);
    if (detail.occupancy === "owned-externally") {
      throw new RuntimeSessionError("Claude Code session is open in another client", "SESSION_OCCUPIED");
    }
    const effectiveInput = runOptions?.goal
      ? `/goal ${runOptions.goal.objective}`
      : input;
    const stagedFiles = await stagePromptFiles(runOptions?.attachments, "claude-code");
    const promptParts = stagedFiles ? filePromptParts(effectiveInput, stagedFiles).map(part => part.text).join("\n\n") : effectiveInput;
    const initialMessage = claudeUserMessage(promptParts, undefined, images);

    const isDraft = this.drafts.has(nativeSessionId);
    const permissionMode = normalizeToolPermissionMode(runOptions?.permissionMode);
    const canUseTool: CanUseTool | undefined = permissionMode === "full-access"
      ? undefined
      : (toolName, toolInput, options) => this.requestPermission(
          nativeSessionId,
          toolName,
          toolInput,
          options,
          permissionMode,
          detail.cwd,
          runOptions?.brokerRunId,
        );
    const inputQueue = new AsyncEventQueue<SDKUserMessage>();
    const todoMcp = runOptions?.todoMcp ?? this.todoMcpBySession.get(nativeSessionId);
    if (!todoMcp) inputQueue.push(initialMessage);
    const activeQuery = query({
      prompt: inputQueue,
      options: {
        cwd: detail.cwd,
        ...(todoMcp ? { mcpServers: { [runtimeMcpServerName(todoMcp)]: todoMcp } } : {}),
        ...(isDraft ? { sessionId: nativeSessionId } : { resume: nativeSessionId }),
        includePartialMessages: true,
        promptSuggestions: true,
        forwardSubagentText: true,
        agentProgressSummaries: true,
        ...(runOptions?.model?.id ? { model: runOptions.model.id } : {}),
        ...(runOptions?.reasoningEffort ? { effort: runOptions.reasoningEffort } : {}),
        permissionMode: permissionMode === "full-access" ? "bypassPermissions" : "default",
        ...(permissionMode === "full-access"
          ? { allowDangerouslySkipPermissions: true }
          : { canUseTool }),
        tools: { type: "preset", preset: "claude_code" },
        skills: "all",
      } as Parameters<typeof query>[0]["options"],
    });
    this.activeQueries.set(nativeSessionId, activeQuery);
    if (!todoMcp) this.activeInputs.set(nativeSessionId, inputQueue);
    this.ownedSessions.add(nativeSessionId);
    const permissionQueue = new AsyncEventQueue<AgentEvent>();
    this.permissionEvents.set(nativeSessionId, (event) => permissionQueue.push(event));

    let streamedText = "";
    let finalMessageId: string | undefined;
    let readingSuggestion = false;
    let streamedReasoning = false;
    const subagents = new ClaudeSubagentTracker();
    let mainResult: Extract<SDKMessage, { type: "result" }> | null = null;
    try {
      if (todoMcp) {
        // Initialize and discover scoped tools before the user's first prompt
        // can reach the model; a configured process is not a connected MCP.
        await activeQuery.initializationResult();
        if (this.abortedSessions.has(nativeSessionId)) { yield { type: "turn_aborted" }; return; }
        const serverName = runtimeMcpServerName(todoMcp);
        const expectedTools = runtimeMcpExpectedTools(todoMcp);
        const configured = await activeQuery.setMcpServers({ [serverName]: todoMcp });
        if (this.abortedSessions.has(nativeSessionId)) { yield { type: "turn_aborted" }; return; }
        if (configured.errors[serverName]) throw new RuntimeSessionError(`Claude Code Todo MCP: ${configured.errors[serverName]}`, "NATIVE_PROTOCOL_ERROR");
        const server = (await activeQuery.mcpServerStatus()).find(server => server.name === serverName);
        if (this.abortedSessions.has(nativeSessionId)) { yield { type: "turn_aborted" }; return; }
        if (server?.status !== "connected" || !expectedTools.every(name => server.tools?.some(tool => tool.name === name || tool.name.endsWith(`__${name}`)))) {
          throw new RuntimeSessionError(`Claude Code MCP is unavailable or did not expose ${expectedTools.join(", ")}`, "NATIVE_PROTOCOL_ERROR");
        }
        inputQueue.push(initialMessage);
        this.todoMcpBySession.set(nativeSessionId, structuredClone(todoMcp));
        this.activeInputs.set(nativeSessionId, inputQueue);
      }
      const sdkIterator = activeQuery[Symbol.asyncIterator]();
      const permissionIterator = permissionQueue[Symbol.asyncIterator]();
      let sdkNext = sdkIterator.next();
      let permissionNext = permissionIterator.next();
      while (true) {
        const next = await Promise.race([
          sdkNext.then((result) => ({ source: "sdk" as const, result })),
          permissionNext.then((result) => ({ source: "permission" as const, result })),
        ]);
        if (next.source === "permission") {
          if (!next.result.done) yield next.result.value;
          permissionNext = permissionIterator.next();
          continue;
        }
        if (next.result.done) {
          const aborted = this.abortedSessions.delete(nativeSessionId);
          const metadata = mainResult ? claudeResultMetadata(mainResult) : {};
          if (subagents.hasActiveBackgroundTasks()) {
            for (const event of subagents.stopActive()) yield event;
            yield aborted
              ? { type: "turn_aborted", ...metadata }
              : {
                  type: "error",
                  message: "Claude Code ended before a background subagent completed",
                  code: "NATIVE_PROTOCOL_ERROR",
                  ...metadata,
                };
            mainResult = null;
          } else if (aborted) {
            yield { type: "turn_aborted", ...metadata };
          }
          break;
        }
        const message = next.result.value;
        // A resumed/sidechain result must never supply this run's terminal data.
        if (message.type === "result" && (
          parentToolUseId(message)
          || (message.session_id && message.session_id !== nativeSessionId)
        )) {
          sdkNext = sdkIterator.next();
          continue;
        }
        if (mainResult && !parentToolUseId(message) && (
          message.type === "assistant" || message.type === "user" || message.type === "stream_event"
        )) mainResult = null;
        if (message.type === "assistant" && !parentToolUseId(message)) finalMessageId = message.uuid;
        sdkNext = sdkIterator.next();
        for (const event of subagents.consume(message)) yield event;
        const events = claudeSdkMessageToEvents(message, streamedText.length > 0, streamedReasoning);
        for (const event of events) {
          if (event.type === "text_chunk") streamedText += event.text;
          if (event.type === "reasoning_summary_delta") streamedReasoning = true;
          yield event;
        }
        if (message.type === "system" && message.subtype === "init" && message.session_id !== nativeSessionId) {
          throw new RuntimeSessionError(
            `Claude Code returned unexpected session ID ${message.session_id}`,
            "NATIVE_PROTOCOL_ERROR",
          );
        }
        if (message.type === "result") {
          mainResult = message;
          const contextUsage = claudeContextUsageEvent(mainResult, ++this.contextUsageRequestIndex);
          if (contextUsage) yield contextUsage;
        }
        if (mainResult && !subagents.hasActiveBackgroundTasks()) {
          const terminal = claudeResultToEvent(mainResult, streamedText);
          if (terminal.type === "done" && finalMessageId && terminal.finalText.trim()) {
            // The SDK emits prompt_suggestion *after* result. Release the run
            // immediately while the bounded reader owns the rest of the stream.
            this.predictions.completed(nativeSessionId, finalMessageId, signal =>
              readClaudeSuggestion(nativeSessionId, sdkIterator, sdkNext, signal));
            readingSuggestion = true;
            void this.predictions.request(nativeSessionId, finalMessageId).finally(() => {
              inputQueue.close();
              activeQuery.close();
            });
          }
          yield terminal.type === "done" && finalMessageId
            ? { ...terminal, forkPoint: { messageId: finalMessageId } }
            : terminal;
          mainResult = null;
          break;
        }
      }
      this.drafts.delete(nativeSessionId);
    } catch (error) {
      if (todoMcp && this.abortedSessions.has(nativeSessionId)) { yield { type: "turn_aborted" }; return; }
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof RuntimeSessionError ? error.code : "NATIVE_PROTOCOL_ERROR";
      logGlobal("error", "claude-adapter", "claude run failed", error, {
        nativeSessionId,
        code,
        message,
      });
      yield { type: "error", message, code, ...(mainResult ? claudeResultMetadata(mainResult) : {}) };
    } finally {
      this.rejectPermissionsForSession(nativeSessionId, "Claude Code run ended");
      permissionQueue.close();
      if (!readingSuggestion) inputQueue.close();
      this.permissionEvents.delete(nativeSessionId);
      this.activeQueries.delete(nativeSessionId);
      this.activeInputs.delete(nativeSessionId);
      this.ownedSessions.delete(nativeSessionId);
      this.abortedSessions.delete(nativeSessionId);
      if (!readingSuggestion) activeQuery.close();
    }
  }

  readonly supportsImageSteering = true;

  async getCapabilities() {
    return { promptFileAttachments: true };
  }

  async steer(nativeSessionId: string, input: string, messageId?: string, images?: string[]): Promise<boolean> {
    const inputQueue = this.activeInputs.get(nativeSessionId);
    if (!inputQueue) return false;
    const uuid = messageId && CLAUDE_SESSION_ID.test(messageId) ? messageId as ReturnType<typeof randomUUID> : randomUUID();
    this.sessionSteeringIds(nativeSessionId).add(uuid);
    inputQueue.push({ ...claudeUserMessage(input, "now", images), uuid });
    return true;
  }

  async abort(nativeSessionId: string): Promise<void> {
    const activeQuery = this.activeQueries.get(nativeSessionId);
    if (!activeQuery) return;
    this.abortedSessions.add(nativeSessionId);
    await activeQuery.interrupt().catch(() => undefined);
    activeQuery.close();
  }

  async answerQuestion(questionId: string, answer: RuntimeQuestionAnswer): Promise<boolean> {
    const pending = this.pendingPermissions.get(questionId);
    if (!pending) return false;
    this.pendingPermissions.delete(questionId);
    if (answer.answer === "允许一次" || answer.answer === "本会话允许") {
      pending.resolve({
        behavior: "allow",
        updatedInput: pending.input,
        ...(answer.answer === "本会话允许" && pending.suggestions?.length
          ? { updatedPermissions: pending.suggestions }
          : {}),
      });
    } else {
      pending.resolve({
        behavior: "deny",
        message: answer.answer === "取消" ? "User cancelled the operation" : "User declined the operation",
        interrupt: answer.answer === "取消",
      });
    }
    return true;
  }

  async dispose(): Promise<void> {
    this.predictions.reset();
    for (const inputQueue of this.activeInputs.values()) inputQueue.close();
    this.activeInputs.clear();
    this.steeringIds.clear();
    for (const activeQuery of this.activeQueries.values()) activeQuery.close();
    this.activeQueries.clear();
    this.ownedSessions.clear();
    this.todoMcpBySession.clear();
    this.pagerStates.clear();
    for (const [questionId, pending] of this.pendingPermissions) {
      pending.resolve({ behavior: "deny", message: "Customer Agent is shutting down", interrupt: true });
      this.pendingPermissions.delete(questionId);
    }
  }

  private async listAllSessions(): Promise<SDKSessionInfo[]> {
    const sessions: SDKSessionInfo[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const page = await listSessions({ limit: PAGE_SIZE, offset });
      sessions.push(...page);
      if (page.length < PAGE_SIZE) return sessions;
    }
  }

  private async sessionDirOptions(nativeSessionId: string): Promise<{ dir: string } | undefined> {
    const info = await getSessionInfo(nativeSessionId).catch(() => undefined);
    const dir = info?.cwd?.trim();
    return dir ? { dir } : undefined;
  }

  /**
   * Converted transcript messages for native paging. Cached per session and
   * validated against the transcript's mtime+size; an append-only growth is
   * continued from the last consumed complete line instead of a full re-read.
   */
  private async loadTranscriptMessages(nativeSessionId: string): Promise<Message[] | null> {
    const path = await this.findSessionPath(nativeSessionId);
    if (!path) {
      this.pagerStates.delete(nativeSessionId);
      return null;
    }
    let size: number;
    let ino: number;
    let stamp: string;
    try {
      const entry = await stat(path);
      size = entry.size;
      ino = Number(entry.ino);
      stamp = `${entry.mtimeMs}:${size}`;
    } catch {
      this.pagerStates.delete(nativeSessionId);
      return null;
    }
    const state = this.pagerStates.get(nativeSessionId);
    if (state && state.path === path && state.fileStamp === stamp) return state.messages;
    if (state && state.path === path && state.ino === ino && size >= state.consumedBytes) {
      const chunk = await readTranscriptChunk(path, state.consumedBytes, size, state.tail);
      const appended = claudeHistoryToMessages(parseTranscriptEntries(chunk.text), true, this.sessionSteeringIds(nativeSessionId));
      state.messages = [...state.messages, ...appended];
      state.consumedBytes = chunk.consumed;
      state.tail = chunk.tail;
      state.fileStamp = stamp;
      state.events = undefined;
      return state.messages;
    }
    const whole = await readWholeTranscript(path);
    const messages = claudeHistoryToMessages(parseTranscriptEntries(whole.text), true, this.sessionSteeringIds(nativeSessionId));
    this.pagerStates.set(nativeSessionId, {
      path,
      ino,
      consumedBytes: whole.consumed,
      tail: whole.tail,
      fileStamp: stamp,
      messages,
    });
    while (this.pagerStates.size > 32) {
      const oldest = this.pagerStates.keys().next().value as string | undefined;
      if (!oldest) break;
      this.pagerStates.delete(oldest);
    }
    return messages;
  }

  /** Child agents can keep writing while the parent transcript is unchanged. */
  private async pagerEvents(nativeSessionId: string, cwd: string, messages: Message[]): Promise<AgentEvent[]> {
    const state = this.pagerStates.get(nativeSessionId);
    const hasSubagents = messages.some((message) => message.toolCalls?.some((toolCall) => toolCall.name === "Agent"));
    const childStamp = state && hasSubagents
      ? await this.subagentTranscriptStamp(nativeSessionId, state.path)
      : "";
    const eventsStamp = `${state?.fileStamp ?? ""}:${childStamp}`;
    if (state?.events && state.eventsStamp === eventsStamp) return state.events;
    const events = await this.recoverSubagentActivities(nativeSessionId, cwd, messages).catch(() => []);
    if (state) {
      state.events = events;
      state.eventsStamp = eventsStamp;
    }
    return events;
  }

  private async subagentTranscriptStamp(nativeSessionId: string, sessionPath: string): Promise<string> {
    const directory = join(dirname(sessionPath), nativeSessionId, "subagents");
    const names = await readdir(directory).catch(() => [] as string[]);
    const stamps = await Promise.all(names
      .filter((name) => /^agent-[a-z0-9_-]+\.(?:meta\.json|jsonl)$/i.test(name))
      .sort()
      .map(async (name) => {
        const entry = await stat(join(directory, name)).catch(() => null);
        return entry ? `${name}:${entry.ino}:${entry.mtimeMs}:${entry.size}` : `${name}:missing`;
      }));
    return stamps.join("|");
  }

  private async findSession(nativeSessionId: string): Promise<SDKSessionInfo | undefined> {
    const cached = this.sessionInfoCache.get(nativeSessionId);
    if (cached) {
      const path = await this.findSessionPath(nativeSessionId);
      if (path && await transcriptStamp(path) === cached.stamp) return cached.info;
      this.sessionInfoCache.delete(nativeSessionId);
    }
    let offset = 0;
    while (true) {
      const page = await listSessions({ limit: PAGE_SIZE, offset });
      const found = page.find((session) => session.sessionId === nativeSessionId);
      if (found) {
        await this.cacheSessionInfo(nativeSessionId, found);
        return found;
      }
      if (page.length < PAGE_SIZE) return undefined;
      offset += PAGE_SIZE;
    }
  }

  private async cacheSessionInfo(nativeSessionId: string, info: SDKSessionInfo): Promise<void> {
    const path = await this.findSessionPath(nativeSessionId);
    if (!path) return;
    this.sessionInfoCache.set(nativeSessionId, { info, stamp: await transcriptStamp(path) });
  }

  private async externalOccupancy(): Promise<Set<string>> {
    const now = Date.now();
    let raw: Set<string>;
    if (this.occupancyCache && now - this.occupancyCache.at < this.occupancyTtlMs) {
      raw = this.occupancyCache.raw;
    } else {
      const [openFiles, agentRecords] = await Promise.all([
        listOpenSessionFiles("claude", this.sessionRoot),
        listClaudeAgentRecords(),
      ]);
      raw = new Set<string>();
      for (const path of openFiles) {
        const name = basename(path);
        if (name.endsWith(".jsonl")) raw.add(name.slice(0, -6));
      }
      for (const record of agentRecords) {
        if (!record.sessionId) continue;
        const active = record.state !== "done"
          || record.status === "active"
          || record.status === "running";
        if (active) raw.add(record.sessionId);
      }
      this.occupancyCache = { at: now, raw };
    }
    const occupied = new Set(raw);
    for (const sessionId of this.ownedSessions) occupied.delete(sessionId);
    return occupied;
  }

  private async recoverSubagentActivities(
    nativeSessionId: string,
    cwd: string,
    messages: Message[],
  ): Promise<AgentEvent[]> {
    const parentToolCallIds = new Set(messages.flatMap((message) =>
      (message.toolCalls ?? [])
        .filter((toolCall) => toolCall.name === "Agent")
        .map((toolCall) => toolCall.id),
    ));
    if (parentToolCallIds.size === 0) return [];
    const sessionPath = await this.findSessionPath(nativeSessionId);
    if (!sessionPath) return [];
    const subagentsDirectory = join(dirname(sessionPath), nativeSessionId, "subagents");
    const agentIds = await listSubagents(nativeSessionId, cwd ? { dir: cwd } : undefined).catch(() => []);
    const events = await Promise.all(agentIds.map(async (agentId): Promise<AgentEvent | null> => {
      if (!/^[a-z0-9_-]+$/i.test(agentId)) return null;
      try {
        const metadata = JSON.parse(
          await readFile(join(subagentsDirectory, `agent-${agentId}.meta.json`), "utf8"),
        ) as ClaudeSubagentMetadata;
        if (typeof metadata.toolUseId !== "string" || !parentToolCallIds.has(metadata.toolUseId)) return null;
        if (typeof metadata.description !== "string" || !metadata.description.trim()) return null;
        const transcript = await getSubagentMessages(
          nativeSessionId,
          agentId,
          cwd ? { dir: cwd } : undefined,
        );
        const childMessages = claudeHistoryToMessages(transcript, false);
        if (childMessages.length === 0) return null;
        const summary = [...childMessages].reverse().find(
          (message) => message.role === "assistant" && message.content.trim(),
        )?.content.trim();
        return {
          type: "native_subagent_update",
          activity: {
            taskId: agentId,
            parentToolCallId: metadata.toolUseId,
            agentName: typeof metadata.agentType === "string" ? metadata.agentType : undefined,
            description: metadata.description.trim(),
            status: summary ? "completed" : "stopped",
            spawnDepth: typeof metadata.spawnDepth === "number" ? metadata.spawnDepth : undefined,
            summary,
            messages: childMessages,
          },
        };
      } catch {
        return null;
      }
    }));
    return events.filter((event): event is AgentEvent => event !== null);
  }

  private async findSessionPath(nativeSessionId: string): Promise<string | null> {
    if (basename(nativeSessionId) !== nativeSessionId || !CLAUDE_SESSION_ID.test(nativeSessionId)) return null;
    const cachedPath = this.sessionPaths.get(nativeSessionId);
    if (cachedPath && (await stat(cachedPath).then((entry) => entry.isFile()).catch(() => false))) {
      return cachedPath;
    }
    this.sessionPaths.delete(nativeSessionId);
    let projectDirectories;
    try {
      projectDirectories = await readdir(this.sessionRoot, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const directory of projectDirectories) {
      if (!directory.isDirectory()) continue;
      const candidate = join(this.sessionRoot, directory.name, `${nativeSessionId}.jsonl`);
      try {
        if ((await stat(candidate)).isFile()) {
          // Not caching misses: a running session's transcript may not exist yet.
          this.sessionPaths.set(nativeSessionId, candidate);
          return candidate;
        }
      } catch {
        // Continue across project directories; session IDs are globally unique.
      }
    }
    return null;
  }

  private async toSummary(session: SDKSessionInfo, occupiedIds: Set<string>): Promise<UnifiedSessionSummary> {
    const ownedByUs = this.ownedSessions.has(session.sessionId);
    const occupied = occupiedIds.has(session.sessionId);
    const occupancy = ownedByUs
      ? "owned-by-customer-agent" as const
      : occupied
        ? "owned-externally" as const
        : "available" as const;
    const timestamp = new Date(session.lastModified).toISOString();
    const cwd = session.cwd?.trim() || await this.readSessionCwd(session.sessionId);
    return {
      id: encodeUnifiedSessionId(this.agentType, session.sessionId),
      agentType: this.agentType,
      nativeSessionId: session.sessionId,
      title: (session.customTitle || session.summary || session.firstPrompt || "Claude Code session").trim(),
      cwd,
      created: new Date(session.createdAt ?? session.lastModified).toISOString(),
      updated: timestamp,
      status: occupancy === "available" ? "idle" : "running",
      occupancy,
      sourceLabel: "Claude Code CLI",
      canResume: occupancy !== "owned-externally",
      canDelete: true,
    };
  }

  private async readSessionCwd(nativeSessionId: string): Promise<string> {
    const path = await this.findSessionPath(nativeSessionId);
    if (!path) return "";
    let handle: FileHandle | undefined;
    try {
      handle = await open(path, "r");
      const buffer = Buffer.alloc(TRANSCRIPT_SCAN_CHUNK_SIZE);
      const decoder = new StringDecoder("utf8");
      let pending = "";
      let position = 0;
      while (position < TRANSCRIPT_CWD_SCAN_LIMIT) {
        const length = Math.min(buffer.length, TRANSCRIPT_CWD_SCAN_LIMIT - position);
        const { bytesRead } = await handle.read(buffer, 0, length, position);
        if (bytesRead === 0) return cwdFromTranscriptLine(pending + decoder.end());
        position += bytesRead;
        pending += decoder.write(buffer.subarray(0, bytesRead));
        let newline = pending.indexOf("\n");
        while (newline >= 0) {
          const cwd = cwdFromTranscriptLine(pending.slice(0, newline));
          if (cwd) return cwd;
          pending = pending.slice(newline + 1);
          newline = pending.indexOf("\n");
        }
      }
      return cwdFromTranscriptLine(pending + decoder.end());
    } catch {
      return "";
    } finally {
      await handle?.close().catch(() => undefined);
    }
    return "";
  }

  private requestPermission(
    nativeSessionId: string,
    toolName: string,
    input: Record<string, unknown>,
    options: Parameters<CanUseTool>[2],
    permissionMode: ToolPermissionMode,
    cwd: string,
    brokerRunId?: string,
  ): Promise<PermissionResult> {
    const classification = classifyClaudePermission(toolName, input, cwd);
    if (!requiresClaudeApproval(permissionMode, classification)) {
      return Promise.resolve({ behavior: "allow", updatedInput: input });
    }
    const questionId = brokerRunId
      ? `native:${brokerRunId}:${options.requestId}`
      : `claude:${nativeSessionId}:${options.requestId}`;
    return new Promise<PermissionResult>((resolve) => {
      const onAbort = () => {
        this.pendingPermissions.delete(questionId);
        resolve({ behavior: "deny", message: "Operation aborted", interrupt: true });
      };
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
      this.pendingPermissions.set(questionId, {
        nativeSessionId,
        input,
        suggestions: options.suggestions,
        resolve: (result) => {
          options.signal.removeEventListener("abort", onAbort);
          resolve(result);
        },
      });
      // Permission requests arrive while run() is iterating, so surface them as
      // a synthetic SDK event through the same renderer event channel.
      const event: AgentEvent = {
        type: "ask_user",
        questionId,
        question: options.title || options.decisionReason || classification.summary || `Claude Code requests permission to use ${toolName}`,
        options: [
          { label: "允许一次", description: options.description || "Allow this operation once" },
          { label: "本会话允许", description: "Allow the suggested operation for this session" },
          { label: "拒绝", description: "Decline this operation" },
          { label: "取消", description: "Cancel the current operation" },
        ],
      };
      this.permissionEvents.get(nativeSessionId)?.(event);
    });
  }

  private readonly permissionEvents = new Map<string, (event: AgentEvent) => void>();

  private rejectPermissionsForSession(nativeSessionId: string, message: string): void {
    for (const [questionId, pending] of this.pendingPermissions) {
      if (pending.nativeSessionId !== nativeSessionId) continue;
      pending.resolve({ behavior: "deny", message, interrupt: true });
      this.pendingPermissions.delete(questionId);
    }
  }
}

function mergeClaudeDraftContext(
  summary: UnifiedSessionSummary,
  draft?: UnifiedSessionSummary,
): UnifiedSessionSummary {
  if (!draft) return summary;
  return {
    ...summary,
    cwd: summary.cwd || draft.cwd,
    projectId: summary.projectId ?? draft.projectId,
  };
}

export function claudeWorkspaceId(cwd: string): string {
  return `cwd_${Buffer.from(resolve(cwd), "utf8").toString("base64url")}`;
}

async function runClaudeCli(args: string[]) {
  const launch = process.platform === "win32"
    ? await resolveNativeCliCommand("claude-code")
    : { command: "claude", args: [], env: {} };
  return execFileAsync(launch.command, [...(launch.args ?? []), ...args], {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
}

async function listClaudeAgentRecords(): Promise<ClaudeAgentRecord[]> {
  try {
    const { stdout } = await runClaudeCli(["agents", "--json", "--all"]);
    const value = JSON.parse(stdout) as unknown;
    return Array.isArray(value) ? value as ClaudeAgentRecord[] : [];
  } catch {
    return [];
  }
}

async function readClaudeSuggestion(
  sessionId: string,
  iterator: AsyncIterator<SDKMessage>,
  pending: Promise<IteratorResult<SDKMessage>>,
  cancel: AbortSignal,
): Promise<string | null> {
  // The SDK can also suppress suggestions (e.g. first turn or usage limit).
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(6_000)]);
  const stopped = new Promise<null>(resolve => signal.addEventListener("abort", () => resolve(null), { once: true }));
  while (!signal.aborted) {
    const next = await Promise.race([pending, stopped]);
    if (!next || next.done) break;
    const message = next.value;
    if (message.type === "prompt_suggestion" && message.session_id === sessionId && !parentToolUseId(message)) {
      return message.suggestion;
    }
    if (message.type === "user" || message.type === "assistant" || message.type === "result") break;
    pending = iterator.next();
  }
  return null;
}
