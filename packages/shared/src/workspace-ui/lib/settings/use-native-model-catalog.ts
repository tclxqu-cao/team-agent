import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { AgentType, RuntimeModelInfo } from "../../../contracts/agent-api";

export type NativeModelCatalogStatus = "loading" | "ready" | "empty" | "unsupported" | "error";

export interface NativeModelCatalogState {
  scope: string;
  models: RuntimeModelInfo[];
  status: NativeModelCatalogStatus;
  error: string | null;
}

type LoadModels = (agentType: AgentType) => Promise<{ models: RuntimeModelInfo[]; supported?: boolean }>;

function catalogRequiresSession(agentType: AgentType): boolean {
  return agentType === "qoder" || agentType === "zcode" || agentType === "agy";
}

export function nativeModelCatalogScope(agentType: AgentType, sessionId: string | null): string {
  return JSON.stringify([agentType, catalogRequiresSession(agentType) ? sessionId : null]);
}

function loadingCatalog(scope: string): NativeModelCatalogState {
  return { scope, models: [], status: "loading", error: null };
}

/** These runtimes can return an empty catalog before session initialization. */
export function isNativeModelCatalogReady(agentType: AgentType, state: NativeModelCatalogState): boolean {
  // An empty plugin snapshot must not erase the saved provider/model pair.
  if (agentType === "opencode") return state.status === "ready";
  return state.status === "ready" || (!catalogRequiresSession(agentType) && (state.status === "empty" || state.status === "unsupported"));
}

/** Each request has its own lifetime, including when an Agent is selected again. */
export function requestNativeModelCatalog(
  scope: string,
  agentType: AgentType,
  loadModels: LoadModels,
  publish: (state: NativeModelCatalogState) => void,
): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = Date.now();
  publish(loadingCatalog(scope));
  // Each backend read has a short deadline. Keep a single loading state across
  // reads while OpenCode activates plugins, without a long-lived IPC request.
  const load = async () => {
    try {
      const result = await loadModels(agentType);
      if (cancelled) return;
      const models = result.supported === false ? [] : result.models ?? [];
      if (agentType === "opencode" && result.supported !== false && !models.length && Date.now() - started < 55_000) {
        timer = setTimeout(load, 1_000);
        return;
      }
      publish({ scope, models, status: result.supported === false ? "unsupported" : models.length ? "ready" : "empty", error: null });
    } catch (cause) {
      if (!cancelled) publish({ scope, models: [], status: "error", error: cause instanceof Error ? cause.message : "模型列表加载失败" });
    }
  };
  void load();
  return () => { cancelled = true; clearTimeout(timer); };
}

function loadAgentModels(agentType: AgentType) {
  if (!window.agentApi?.listAgentModels) throw new Error("当前服务未提供模型列表接口，请更新服务");
  return window.agentApi.listAgentModels(agentType);
}

// OpenCode lists configured providers for the whole connection, independent of
// the selected conversation. A pending request survives switching away and back.
const freshMs = 60_000;
const maxAgeMs = 5 * 60_000;
type ModelApi = { listAgentModels: LoadModels };
const connections = new WeakMap<ModelApi, ReturnType<typeof createOpenCodeCatalog>>();

function createOpenCodeCatalog(api: ModelApi) {
  const scope = nativeModelCatalogScope("opencode", null);
  const loading = loadingCatalog(scope);
  let state = loading;
  let loadedAt = 0;
  let pending = false;
  const listeners = new Set<() => void>();
  return {
    snapshot: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    refresh() {
      if (pending || (state.status === "ready" && Date.now() - loadedAt < freshMs)) return;
      pending = true;
      requestNativeModelCatalog(scope, "opencode", type => api.listAgentModels(type), next => {
        if (next.status === "loading" && state.status === "ready" && Date.now() - loadedAt < maxAgeMs) return;
        pending = next.status === "loading";
        if (next.status === "ready") loadedAt = Date.now();
        state = next;
        listeners.forEach(notify => notify());
      });
    },
  };
}

export function openCodeCatalogFor(api: ModelApi) {
  let catalog = connections.get(api);
  if (!catalog) {
    catalog = createOpenCodeCatalog(api);
    connections.set(api, catalog);
  }
  return catalog;
}

const noSubscription = () => () => {};
const noSnapshot = () => null;

export function useNativeModelCatalog(agentType: AgentType, enabled: boolean, sessionId: string | null) {
  const scope = nativeModelCatalogScope(agentType, sessionId);
  const [state, setState] = useState<NativeModelCatalogState>(() => loadingCatalog(scope));
  const [revision, setRevision] = useState(0);
  const openCode = enabled && agentType === "opencode" && typeof window !== "undefined" && window.agentApi
    ? openCodeCatalogFor(window.agentApi) : undefined;
  const shared = useSyncExternalStore(openCode?.subscribe ?? noSubscription, openCode?.snapshot ?? noSnapshot, noSnapshot);
  const retry = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => { openCode?.refresh(); }, [openCode, sessionId, revision]);
  useEffect(() => {
    if (!enabled || openCode) return;
    return requestNativeModelCatalog(scope, agentType, loadAgentModels, setState);
  }, [agentType, enabled, scope, revision, openCode]);
  const current = shared ?? (enabled && state.scope === scope ? state : loadingCatalog(scope));
  return { ...current, catalogReady: enabled && isNativeModelCatalogReady(agentType, current), retry };
}
