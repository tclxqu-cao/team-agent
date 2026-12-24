import { randomUUID } from "node:crypto";
import { normalizeToolPermissionMode, type AgentType, type CatalogSession, type SessionCatalogPage } from "@agent/core";
import type { UnifiedSessionSummary } from "@agent/native-runtime";
import { agentHost } from "../../app/api/agent-host";
import { getNativeRuntimeService } from "../native-runtime/native-runtime-service";
import { getServerBaseDir } from "../host/server-data-dir";
import { readSessionPreviews, searchIndexedSessions, sessionSearchPath } from "../session-search/index.mjs";
import { updateSessionPreview } from "../session-search/observe";
import { collaborationSessionIds } from "../collaboration/visibility";
import { isPersonalAgentSessionId } from "@agent/shared/contracts/personal-agent";
import { getEngineSwitchRepository } from "../engine-switch/state";
import { restorePreviouslyDeletedEngineThreads } from "../engine-switch/delete-session";

interface LiveNativeCatalog {
  promise: Promise<UnifiedSessionSummary[]>;
  pending: boolean;
  expiresAt: number;
  sessions?: UnifiedSessionSummary[];
  failure?: { error: unknown };
}
const liveHost = globalThis as typeof globalThis & { __liveNativeSessionCatalog?: LiveNativeCatalog };
const LIVE_NATIVE_CATALOG_TTL_MS = 15_000;
const PICKER_REFRESH_WAIT_MS = 1_000;

/** Keep discovery shared and running after the picker stops waiting for it. */
async function pickerNativeSessions(entry: LiveNativeCatalog): Promise<UnifiedSessionSummary[]> {
  if (entry.sessions) return entry.sessions;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      entry.promise,
      new Promise<UnifiedSessionSummary[]>(resolve => {
        timer = setTimeout(() => resolve(entry.sessions ?? []), PICKER_REFRESH_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Runtime list() is explicitly cached until invalidated. Live views must refresh
 * discovery; coalesce viewers and searches without turning every poll into a scan. */
function liveNativeSessions(backgroundRefresh = false): Promise<UnifiedSessionSummary[]> | UnifiedSessionSummary[] {
  const existing = liveHost.__liveNativeSessionCatalog;
  if (existing?.sessions) {
    if (!existing.pending && existing.expiresAt <= Date.now()) {
      existing.pending = true;
      existing.promise = refreshLiveNativeCatalog(existing);
    }
    if (backgroundRefresh && existing.pending) {
      void existing.promise.catch(() => undefined);
      return existing.sessions;
    }
    // Status-sensitive consumers still await fresh activity; the picker
    // follows up in the background while cached tasks remain selectable.
    return existing.pending ? existing.promise : existing.sessions;
  }
  if (existing) return backgroundRefresh ? pickerNativeSessions(existing) : existing.promise;
  const entry: LiveNativeCatalog = { promise: Promise.resolve([]), pending: true, expiresAt: 0 };
  entry.promise = refreshLiveNativeCatalog(entry);
  liveHost.__liveNativeSessionCatalog = entry;
  return backgroundRefresh ? pickerNativeSessions(entry) : entry.promise;
}

function refreshLiveNativeCatalog(entry: LiveNativeCatalog): Promise<UnifiedSessionSummary[]> {
  return getNativeRuntimeService().refresh().then(sessions => {
    entry.sessions = sessions;
    // Match the visible list's polling interval so nearby viewers, searches
    // and run-state updates reuse discovery instead of repeatedly scanning it.
    entry.expiresAt = Date.now() + LIVE_NATIVE_CATALOG_TTL_MS;
    return sessions;
  }, error => {
    if (!entry.sessions) {
      // A bounded picker request may have returned already. Keep a late
      // failure until the next reader can report it and offer a retry.
      entry.failure = { error };
      throw error;
    }
    entry.expiresAt = Date.now() + LIVE_NATIVE_CATALOG_TTL_MS;
    console.warn("Native session catalog refresh failed; serving cached sessions:", error);
    return entry.sessions;
  }).finally(() => {
    entry.pending = false;
  });
}

/** Shared source for existing chat lists, the selector, and the running Dashboard. */
export async function discoverSessions(projectId?: string, refresh = false, options: { includeInternal?: boolean; live?: boolean; backgroundRefresh?: boolean } = {}) {
  // Recovery may need to contact a past native engine. Keep the shared
  // directory available while that engine checks its old session.
  void restorePreviouslyDeletedEngineThreads();
  const hidden = options.includeInternal ? new Set<string>() : collaborationSessionIds();
  const superseded = getEngineSwitchRepository().supersededSessions();
  const visible = (session: { id: string }) => !hidden.has(session.id) && !superseded.has(session.id);
  const store = agentHost.getSessionStore();
  const summaries = store.listSummaries ? await store.listSummaries(projectId)
    : (await store.list(projectId)).map(({ messages: _messages, events: _events, ...summary }) => summary);
  const sessions = summaries.filter(visible);
  const tagged = sessions.map(session => ({
    ...session,
    agentType: "customer-agent" as const,
    messageQueueVersion: 1 as const,
    canDelete: !isPersonalAgentSessionId(session.id) && !agentHost.isSessionRunning(session.id),
    permissionMode: normalizeToolPermissionMode(session.metadata.permissionMode),
  }));
  try {
    const service = getNativeRuntimeService();
    const discoveredNative = options.live
      ? await liveNativeSessions(options.backgroundRefresh)
      : refresh ? await service.refresh(projectId) : await service.list(projectId);
    const native = discoveredNative.filter(session => (!projectId || session.projectId === projectId) && visible(session));
    const entry = liveHost.__liveNativeSessionCatalog;
    return { sessions: [...tagged, ...native],
      ...(options.backgroundRefresh && entry && (entry.pending || entry.sessions !== discoveredNative) ? { refreshing: true } : {}) };
  } catch (error) {
    const failed = liveHost.__liveNativeSessionCatalog;
    if (options.live && failed?.failure && failed.failure.error === error) delete liveHost.__liveNativeSessionCatalog;
    console.error("Native session discovery failed:", error);
    return { sessions: tagged, refreshing: false, discoveryError: error instanceof Error ? error.message : "原生会话发现失败" };
  }
}

export async function catalogSessions(includeInternal = false, backgroundRefresh = false): Promise<{ sessions: CatalogSession[]; discoveryError?: string; refreshing?: boolean }> {
  const discovered = await discoverSessions(undefined, false, { includeInternal, live: true, backgroundRefresh });
  const projects = await agentHost.getProjectStore().list();
  const paths = new Map(projects.map(p => [p.id, p.description]));
  return { discoveryError: discovered.discoveryError,
    ...(discovered.refreshing ? { refreshing: true } : {}),
    sessions: discovered.sessions.filter(session => !isPersonalAgentSessionId(session.id)).map(session => ({
    id: session.id, agentType: session.agentType, title: session.title || "未命名会话",
    cwd: "cwd" in session ? session.cwd : paths.get(session.projectId) || "",
    projectId: session.projectId, updated: session.updated,
    ...("completedAt" in session && session.completedAt ? { completedAt: session.completedAt } : {}),
    ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    status: session.agentType === "customer-agent" && !("occupancy" in session)
      ? agentHost.isSessionRunning(session.id) ? "running" : session.status === "failed" ? "failed" : session.status === "completed" ? "completed" : "idle"
      : session.status as CatalogSession["status"],
    canResume: "canResume" in session ? session.canResume : true,
    ...("occupancy" in session ? { occupancy: session.occupancy, readOnly: session.readOnly } : {}),
  })) };
}

function indexingInBackground() {
  return Reflect.get(globalThis, Symbol.for("agentroam.session-search.backfill")) === true;
}

function indexedMatches(query: string) {
  const superseded = getEngineSwitchRepository().supersededSessions();
  const matches = searchIndexedSessions(sessionSearchPath(getServerBaseDir()), query);
  return new Set([...matches].map(id => superseded.get(id) ?? id));
}

export async function querySessionContentMatches(query: string, agentType: AgentType): Promise<{ ids: string[]; indexing?: boolean }> {
  const indexing = indexingInBackground();
  const matches = indexedMatches(query);
  if (!matches.size) return { ids: [], ...(indexing ? { indexing } : {}) };
  const { sessions } = await discoverSessions();
  return {
    ...(indexing ? { indexing } : {}),
    ids: sessions.filter(session => session.agentType === agentType
      && matches.has(session.id) && !isPersonalAgentSessionId(session.id)).map(session => session.id),
  };
}

interface CatalogSnapshot {
  sessions: CatalogSession[];
  byId: Map<string, CatalogSession>;
  removedIds: Set<string>;
  query: string;
  searchContent: boolean;
  expiresAt: number;
}
const shared = globalThis as typeof globalThis & { __sessionCatalogSnapshots?: Map<string, CatalogSnapshot> };
const snapshots = shared.__sessionCatalogSnapshots ??= new Map();

export function removeSessionFromCatalog(sessionId: string) {
  updateSessionPreview(sessionId, null);
  const entry = liveHost.__liveNativeSessionCatalog;
  if (entry?.sessions) {
    liveHost.__liveNativeSessionCatalog = {
      ...entry, pending: false, expiresAt: 0,
      sessions: entry.sessions.filter(session => session.id !== sessionId),
    };
  } else if (entry) {
    delete liveHost.__liveNativeSessionCatalog;
  }
  for (const snapshot of snapshots.values()) {
    snapshot.byId.delete(sessionId);
    snapshot.removedIds.add(sessionId);
  }
}

/** Immutable five-minute result snapshots prevent reordering from skipping/duplicating pages. */
export async function querySessionCatalog(input: { query?: string; cursor?: string; limit?: number; backgroundRefresh?: boolean; searchContent?: boolean; includePreview?: boolean }): Promise<SessionCatalogPage> {
  const query = (input.query ?? "").trim().toLocaleLowerCase();
  const searchContent = input.searchContent === true;
  const limit = Math.min(100, Math.max(1, input.limit ?? 20));
  for (const [id, snapshot] of snapshots) if (snapshot.expiresAt < Date.now()) snapshots.delete(id);
  let id: string, offset = 0, snapshot: CatalogSnapshot | undefined, refreshing = false;
  if (input.cursor) {
    const match = /^catalog\.([a-f0-9-]+)\.(\d+)$/.exec(input.cursor);
    if (!match) throw new Error("会话分页标记无效，请刷新");
    id = match[1]; offset = Number(match[2]); snapshot = snapshots.get(id);
    if (!snapshot || snapshot.query !== query || snapshot.searchContent !== searchContent || !Number.isSafeInteger(offset) || offset > snapshot.sessions.length) throw new Error("会话列表已更新，请刷新重新加载");
  } else {
    const result = await catalogSessions(false, input.backgroundRefresh);
    const { sessions, discoveryError } = result;
    refreshing = result.refreshing ?? false;
    if (discoveryError && !searchContent) throw new Error(`原生会话暂时不可用：${discoveryError}`);
    const matches = searchContent && query ? indexedMatches(query) : undefined;
    const filtered = sessions.filter(session => (
      (searchContent ? session.title : `${session.title} ${session.cwd} ${session.agentType}`).toLocaleLowerCase().includes(query)
      || matches?.has(session.id)
    ));
    filtered.sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id));
    const parentIds = new Set(sessions.map(session => session.parentSessionId));
    const parents = sessions.filter(session => parentIds.has(session.id));
    snapshot = { sessions: filtered, byId: new Map(parents.map(session => [session.id, session])),
      removedIds: new Set(), query, searchContent, expiresAt: Date.now() + 300_000 };
    id = randomUUID(); snapshots.set(id, snapshot);
    if (snapshots.size > 64) snapshots.delete(snapshots.keys().next().value!);
  }
  const data = snapshot.sessions.slice(offset, offset + limit);
  const superseded = getEngineSwitchRepository().supersededSessions();
  const visibleData = data.filter(session => !snapshot.removedIds.has(session.id) && !superseded.has(session.id));
  const seen = new Set(visibleData.map(session => session.id));
  const ancestors: CatalogSession[] = [];
  for (const session of visibleData) {
    let parentId = session.parentSessionId;
    while (parentId && !seen.has(parentId)) {
      const parent = snapshot.byId.get(parentId);
      if (!parent || superseded.has(parent.id) || parent.agentType !== session.agentType) break;
      seen.add(parentId);
      ancestors.push(parent);
      parentId = parent.parentSessionId;
    }
  }
  // Resolve only visible IDs after filtering. Don't copy message bodies into shared snapshots.
  const previews = input.includePreview ? readSessionPreviews(sessionSearchPath(getServerBaseDir()), [...seen]) : undefined;
  const withPreview = (row: CatalogSession) => {
    const lastUserMessage = previews?.get(row.id);
    return lastUserMessage ? { ...row, lastUserMessage } : row;
  };
  return { data: visibleData.map(withPreview), nextCursor: offset + data.length < snapshot.sessions.length ? `catalog.${id}.${offset + data.length}` : null,
    total: snapshot.sessions.length, ...(ancestors.length ? { ancestors: ancestors.map(withPreview) } : {}),
    ...(refreshing ? { refreshing: true } : {}),
    ...(searchContent && query && indexingInBackground() ? { indexing: true } : {}) };
}
