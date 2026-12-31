import { expect, it, vi } from "vitest";
import type { AgentApi } from "../../../contracts/agent-api";
import { getCachedDashboardSession, resolveDashboardSession, initialSessionNavigation } from "./dashboard-session-navigation";
import { loadProgressiveSessionHistoryPage } from "../session-history/session-history";
import { reconcileWorkspacePage } from "./agent-workspace-cache";

it("opens the requested engine without restoring a different saved session", () => {
  expect(initialSessionNavigation("?session=runtime%3Acodex%3Arequested", "zcode")).toEqual({ agentType: "codex", explicit: true });
  expect(initialSessionNavigation("?session=customer-session", "codex")).toEqual({ agentType: "codex", explicit: true });
  expect(initialSessionNavigation("?agent=claude-code", "zcode")).toEqual({ agentType: "claude-code", explicit: true });
  expect(initialSessionNavigation("?newSession=1", "codex")).toEqual({ agentType: "codex", explicit: true });
});

it("retains the saved partition for ordinary entry and rejects unknown requested engines", () => {
  expect(initialSessionNavigation("", "zcode")).toEqual({ agentType: "zcode", explicit: false });
  expect(initialSessionNavigation("?agent=unknown", "codex")).toEqual({ agentType: "codex", explicit: false });
});

it("keeps the personal chat selected when the ordinary workspace list refreshes", async () => {
  const personal = { id: "personal-agent", cwd: "", title: "我的 Agent", agentType: "customer-agent" as const };
  const methods = { getSession: vi.fn(async () => ({ ...personal })), listAgentWorkspaces: vi.fn() };
  const { snapshot, session } = await resolveDashboardSession(methods as unknown as AgentApi, personal, new AbortController().signal);
  const page = { data: [], nextCursor: null, watermark: null };
  expect(session.projectId).toBe(personal.id);
  expect(reconcileWorkspacePage(snapshot.workspaces, page, true, session.projectId)).toEqual(snapshot.workspaces);
  expect(methods.listAgentWorkspaces).not.toHaveBeenCalled();
});

it("does not replace a Bot conversation with the active session of an Assistant thread", async () => {
  const personal = { id: "personal-agent", cwd: "", title: "我的 Bot", agentType: "customer-agent" as const };
  const assistantId = "assistant-session";
  const api = {
    getSession: vi.fn(async () => ({
      ...personal, id: assistantId, activeSessionId: assistantId, threadKey: "assistant-thread",
      messages: [{ role: "user", content: "Assistant message", images: ["assistant-image"] }],
    })),
    listAgentWorkspaces: vi.fn(),
  } as unknown as AgentApi;

  await expect(resolveDashboardSession(api, personal, new AbortController().signal)).rejects.toThrow("原会话身份不匹配");
  expect(api.listAgentWorkspaces).not.toHaveBeenCalled();
});

it("uses the existing workspace catalog IDs when opening an original or hidden member session", async () => {
  const api = {
    listAgentWorkspaces: vi.fn(async () => ({ data: [{ workspaceId: "native-workspace", agentType: "codex", name: "project", roots: ["/project"], order: 0, source: "native" }], nextCursor: null })),
    listAgentWorkspaceSessions: vi.fn(async () => ({ data: [{ id: "codex:original", title: "原始会话", cwd: "/project", agentType: "codex" }], nextCursor: null })),
    getSession: vi.fn(async (id: string) => ({ id, title: "源会话", cwd: "/project", agentType: "codex" })),
  } as unknown as AgentApi;
  const target = { id: "codex:original", title: "原始会话", cwd: "/project", agentType: "codex" as const };
  const original = await resolveDashboardSession(api, target, new AbortController().signal);
  expect(original.session.projectId).toBe("native-workspace");
  expect(api.getSession).toHaveBeenCalledWith("codex:original", { limit: 1, view: "core" }, { signal: expect.any(AbortSignal) });
  const internal = await resolveDashboardSession(api, { ...target, id: "codex:internal" }, new AbortController().signal);
  expect(internal.session.projectId).toBe("native-workspace");
  expect(api.getSession).toHaveBeenCalledWith("codex:internal", { limit: 1, view: "core" }, { signal: expect.any(AbortSignal) });
  expect(api.listAgentWorkspaceSessions).not.toHaveBeenCalled();
});

const target = { id: "runtime:codex:target", title: "运行任务", cwd: "/project", agentType: "codex" as const };
const workspace = { workspaceId: "project", agentType: "codex" as const, name: "project", roots: ["/project"], order: 0, source: "native" as const };
function fixture() {
  const methods = {
    getSession: vi.fn(async () => ({ ...target, projectId: "project", messages: ["private history"], events: ["private events"], history: { hasMore: true } })),
    listAgentWorkspaces: vi.fn(async () => ({ data: [workspace], nextCursor: null as string | null, watermark: null })),
    listAgentWorkspaceSessions: vi.fn(async () => { throw new Error("Should not scan every session"); }),
  };
  return { api: methods as unknown as AgentApi, ...methods };
}

it("reopens cached metadata synchronously and preserves native ownership and permissions", () => {
  const { api, getSession } = fixture();
  const known = { ...target, projectId: "project", occupancy: "owned-externally", canResume: false,
    permissionMode: "request-approval", nativePermissions: { currentValue: "plan", options: [] } };
  const cached = { workspaces: [workspace], sessions: [known, { ...known, id: "sibling" }] } as Parameters<typeof getCachedDashboardSession>[1];
  const before = JSON.stringify(cached);
  const result = getCachedDashboardSession({ ...target, title: "最新标题" }, cached);
  expect(result).not.toBeInstanceOf(Promise);
  expect(result?.session).toMatchObject({ ...known, title: "最新标题" });
  expect(result?.snapshot.sessions.map(session => session.id)).toEqual(["sibling", target.id]);
  expect(JSON.stringify(cached)).toBe(before);
  expect(getSession).not.toHaveBeenCalled();
  expect(api.listAgentWorkspaces).not.toHaveBeenCalled();
});

it("requires an exact cached identity and workspace before taking the fast path", () => {
  const known = { ...target, projectId: "project" };
  const cached = { workspaces: [workspace], sessions: [known] } as Parameters<typeof getCachedDashboardSession>[1];
  expect(getCachedDashboardSession(target)).toBeUndefined();
  expect(getCachedDashboardSession({ ...target, id: "other" }, cached)).toBeUndefined();
  expect(getCachedDashboardSession({ ...target, agentType: "zcode" }, cached)).toBeUndefined();
  expect(getCachedDashboardSession(target, { ...cached!, workspaces: [] })).toBeUndefined();
});

it("opens a cached workspace with one exact detail request and preserves cached sibling sessions", async () => {
  const { api, getSession, listAgentWorkspaces, listAgentWorkspaceSessions } = fixture();
  const cached = { workspaces: [workspace], sessions: [{ ...target, id: "sibling", projectId: "project" }] } as Parameters<typeof resolveDashboardSession>[3];
  const before = JSON.stringify(cached);
  const result = await resolveDashboardSession(api, target, new AbortController().signal, cached);
  expect(getSession).toHaveBeenCalledTimes(1);
  expect(getSession).toHaveBeenCalledWith(target.id, { limit: 1, view: "core" }, { signal: expect.any(AbortSignal) });
  expect(listAgentWorkspaces).not.toHaveBeenCalled();
  expect(listAgentWorkspaceSessions).not.toHaveBeenCalled();
  expect(result.snapshot.sessions.map(session => session.id)).toEqual(["sibling", target.id]);
  expect(JSON.stringify(cached)).toBe(before);
  expect(result.session).not.toHaveProperty("messages");
  expect(result.session).not.toHaveProperty("events");
  expect(result.session).not.toHaveProperty("history");
});

it("only pages workspace metadata until the target workspace is found", async () => {
  const { api, listAgentWorkspaces, listAgentWorkspaceSessions } = fixture();
  listAgentWorkspaces.mockResolvedValueOnce({ data: [{ ...workspace, workspaceId: "other", roots: ["/other"] }], nextCursor: "next", watermark: null });
  const result = await resolveDashboardSession(api, target, new AbortController().signal);
  expect(result.session.id).toBe(target.id);
  expect(result.session.projectId).toBe("project");
  expect(listAgentWorkspaces).toHaveBeenCalledTimes(2);
  expect(listAgentWorkspaceSessions).not.toHaveBeenCalled();
});

it.each(["wrong-id", "wrong-agent"])("rejects a %s response instead of opening another conversation", async problem => {
  const { api, getSession, listAgentWorkspaces } = fixture();
  getSession.mockResolvedValue({ ...target, id: problem === "wrong-id" ? "another-session" : target.id, agentType: problem === "wrong-agent" ? "qoder" : "codex" } as Awaited<ReturnType<typeof getSession>>);
  await expect(resolveDashboardSession(api, target, new AbortController().signal)).rejects.toThrow("身份不匹配");
  expect(listAgentWorkspaces).not.toHaveBeenCalled();
});

it("cancels an old navigation before resolving its workspace when a newer target is selected", async () => {
  const { api, getSession, listAgentWorkspaces } = fixture();
  const controller = new AbortController();
  getSession.mockImplementationOnce(async () => { controller.abort(); return { ...target } as Awaited<ReturnType<typeof getSession>>; });
  await expect(resolveDashboardSession(api, target, controller.signal)).rejects.toThrow();
  expect(listAgentWorkspaces).not.toHaveBeenCalled();
});

it("can open an accessible internal session without an ordinary workspace entry", async () => {
  const { api, listAgentWorkspaces } = fixture();
  listAgentWorkspaces.mockResolvedValue({ data: [], nextCursor: null, watermark: null });
  const result = await resolveDashboardSession(api, target, new AbortController().signal);
  expect(result.session.id).toBe(target.id);
  expect(result.snapshot.workspaces[0]).toMatchObject({ workspaceId: "project", roots: [target.cwd], canCreateSession: false });
});

it("opens a Customer Agent session without a project or working directory from a direct link", async () => {
  const record = { id: "cloud-session", title: "服务器会话", agentType: "customer-agent" as const, projectId: "" };
  const api = {
    getSession: vi.fn(async () => ({ ...record, messages: [] })),
    listAgentWorkspaces: vi.fn(async () => ({ data: [], nextCursor: null, watermark: null })),
  } as unknown as AgentApi;
  const target = record as Parameters<typeof resolveDashboardSession>[1];
  const result = await resolveDashboardSession(api, target, new AbortController().signal);

  expect(result.session).toMatchObject({ id: record.id, cwd: "", projectId: "session-cloud-session" });
  expect(result.snapshot.workspaces[0]).toMatchObject({ workspaceId: result.session.projectId, roots: [], canCreateSession: false });
  expect(result.initialHistory.sessionId).toBe(record.id);
});

it("terminates repeated workspace cursors instead of waiting indefinitely", async () => {
  const { api, listAgentWorkspaces } = fixture();
  listAgentWorkspaces.mockResolvedValue({ data: [], nextCursor: "repeat", watermark: null });
  await expect(resolveDashboardSession(api, target, new AbortController().signal)).rejects.toThrow("加载中断");
  expect(listAgentWorkspaces).toHaveBeenCalledTimes(2);
});


it("reuses the navigation core page for the first paint instead of reading the same history twice", async () => {
  const { api, getSession } = fixture();
  const detail = { ...target, projectId: "project", messages: [{ role: "user", content: "latest input" }], events: [], history: { delivery: "core", revision: "r1" } };
  getSession.mockResolvedValue(detail as unknown as Awaited<ReturnType<typeof getSession>>);
  const result = await resolveDashboardSession(api, target, new AbortController().signal);
  const paint = vi.fn();
  await loadProgressiveSessionHistoryPage(api, target.id, target.agentType, { limit: 1 }, paint, () => true,
    async () => result.initialHistory!.detail);
  expect(getSession).toHaveBeenCalledTimes(1);
  expect(paint).toHaveBeenCalledWith(detail, "core");
  expect(result.session).not.toHaveProperty("messages");
});

it("reuses the ordinary first history page for other Agents without another loading gap", async () => {
  const { api, getSession } = fixture();
  const other = { ...target, id: "harness-session", agentType: "deepseek-harness" as const };
  getSession.mockResolvedValue({ ...other, projectId: "project" } as unknown as Awaited<ReturnType<typeof getSession>>);
  const result = await resolveDashboardSession(api, other, new AbortController().signal);
  expect(getSession).toHaveBeenCalledWith(other.id, { limit: 1 }, { signal: expect.any(AbortSignal) });
  const paint = vi.fn();
  await loadProgressiveSessionHistoryPage(api, other.id, other.agentType, { limit: 50 }, paint, () => true,
    async () => result.initialHistory.detail);
  expect(getSession).toHaveBeenCalledTimes(1);
  expect(paint).toHaveBeenCalledWith(expect.objectContaining({ id: other.id }), "full");
});

it("provides a distinct history seed when the same session is reopened", async () => {
  const { api } = fixture();
  const first = await resolveDashboardSession(api, target, new AbortController().signal);
  const repeated = await resolveDashboardSession(api, target, new AbortController().signal);
  expect(repeated.initialHistory.sessionId).toBe(first.initialHistory.sessionId);
  expect(repeated.initialHistory).not.toBe(first.initialHistory);
});


it("resolves a switched thread's current engine even before the sidebar index has loaded", async () => {
  const { api, getSession, listAgentWorkspaces } = fixture();
  getSession.mockResolvedValue({ ...target, id: "current-engine", agentType: "claude-code", threadKey: "t", activeSessionId: "current-engine", projectId: "project" } as unknown as Awaited<ReturnType<typeof getSession>>);
  listAgentWorkspaces.mockResolvedValue({ data: [{ ...workspace, agentType: "claude-code" }], nextCursor: null, watermark: null } as unknown as Awaited<ReturnType<typeof listAgentWorkspaces>>);
  const result = await resolveDashboardSession(api, target, new AbortController().signal);
  expect(result.session).toMatchObject({ id: "current-engine", agentType: "claude-code" });
  expect(getSession).toHaveBeenCalledTimes(1);
});
