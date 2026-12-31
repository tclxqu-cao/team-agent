import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentApi } from "../../../contracts/agent-api";
import { createSharedAgentApi, ServiceEventSource, type SharedServiceApi } from "./shared-service";
afterEach(() => vi.useRealTimers());
describe("desktop SSE transport", () => {
  it("refreshes only the selected discussion on a channel change over IPC", async () => {
    let frame!: (data: { id: string; type: string; data?: string }) => void;
    const stream = vi.fn(async (_id: string, _path: string, _last: string) => {});
    const stop = vi.fn(async () => {});
    const api = createSharedAgentApi({
      stream, stop, onFrame: (listener: typeof frame) => { frame = listener; return () => {}; },
    } as unknown as SharedServiceApi, {} as AgentApi);
    const refresh = vi.fn();
    const unsubscribe = api.observeCollaboration!("discussion:1", refresh);
    await Promise.resolve();
    const [id, path] = stream.mock.calls[0];
    expect(path).toBe("/api/collaboration?discussionId=discussion%3A1");
    frame({ id: "another", type: "data", data: "data: changed\n\n" });
    frame({ id, type: "data", data: ": connected\n\ndata: changed\n\n" });
    unsubscribe();
    frame({ id, type: "data", data: "data: changed\n\n" });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith(id);
  });

  it("resumes a long Codex run over IPC at the core snapshot and receives subsequent events once", async () => {
    vi.useFakeTimers();
    let frame: (value: { id: string; type: string; data?: string }) => void = () => {};
    const stream = vi.fn(async (_id: string, _path: string, _lastId: string) => {});
    const stop = vi.fn(async () => {});
    const service = {
      request: vi.fn(async () => ({ status: 200, body: JSON.stringify({
        agentType: "codex", status: "running", snapshotRunStatus: "active",
        snapshotRunId: "long-run", snapshotTurnId: "turn", snapshotRevision: 19477,
        history: { delivery: "core", revision: "rev" }, messages: [], events: [],
      }) })),
      onFrame: (listener: typeof frame) => { frame = listener; return () => {}; },
      stream, stop,
    };
    const api = createSharedAgentApi(service as unknown as SharedServiceApi, {} as AgentApi);
    const events: unknown[] = [];
    const unsubscribe = api.onEvent(event => events.push(event));
    await api.getSession("runtime:codex:desktop", { view: "core", limit: 1 });
    const [id, path, lastId] = stream.mock.calls[0];
    expect(path).toBe("/api/agent/stream?sessionId=runtime%3Acodex%3Adesktop&afterSequence=19477&afterRunId=long-run");
    expect(lastId).toBe("");
    frame({ id, type: "open" });
    for (const sequence of [19477, 19478, 19478, 19479]) {
      const event = { type: sequence === 19479 ? "done" : "thinking", _nativeRunId: "long-run", _nativeSequence: sequence };
      frame({ id, type: "data", data: `id: long-run:${sequence}\ndata: ${JSON.stringify(event)}\n\n` });
    }
    expect(events).toEqual([
      expect.objectContaining({ type: "thinking", _nativeSequence: 19478 }),
      expect.objectContaining({ type: "done", _nativeSequence: 19479 }),
    ]);
    expect(stop).toHaveBeenCalledWith(id);
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes file slices as binary bytes through the authenticated IPC bridge", async () => {
    const uploadId = "a".repeat(32);
    const request = vi.fn(async () => ({ status: 200, body: JSON.stringify({ uploadId, offset: 3 }) }));
    const api = createSharedAgentApi({ request } as unknown as SharedServiceApi, {} as AgentApi);
    const file = new File([Uint8Array.of(0, 255, 128)], "report.bin");
    const result = await api.uploadPromptFile!(file, new AbortController().signal, () => {});
    expect(request).toHaveBeenCalledWith("/api/agent/attachments?size=3&offset=0", "POST", Uint8Array.of(0, 255, 128).buffer);
    expect(result).toEqual({ uploadId, size: 3, name: "report.bin", mimeType: "application/octet-stream" });
  });


  it("loads calendar data through the authenticated shared-service transport", async () => {
    const overview = { days: {}, sources: {}, unscheduled: [], unscheduledSchedules: [] };
    const request = vi.fn(async () => ({ status: 200, body: JSON.stringify(overview) }));
    const api = createSharedAgentApi({ request } as unknown as SharedServiceApi, {} as AgentApi);
    await expect(api.calendarOverview!({ from: "2026-11-01", to: "2026-11-30" })).resolves.toEqual(overview);
    expect(request).toHaveBeenCalledWith("/api/calendar?from=2026-11-01&to=2026-11-30", "GET", undefined);
  });
  it("handles split multiline frames and resumes with the last event id", async () => {
    vi.useFakeTimers();
    let frame: (value: { id: string; type: string; data?: string }) => void = () => {};
    const remove = vi.fn();
    const api = { onFrame: (listener: typeof frame) => { frame = listener; return remove; }, stream: vi.fn(async () => {}), stop: vi.fn(async () => {}) } as unknown as SharedServiceApi;
    const source = new ServiceEventSource("/api/agent/stream?sessionId=one", api);
    const received: string[] = []; source.onmessage = (event) => received.push(event.data);
    await Promise.resolve();
    frame({ id: source.id, type: "open" });
    frame({ id: source.id, type: "data", data: 'id: 17\r\ndata: first\r\nda' });
    frame({ id: source.id, type: "data", data: 'ta: second\r\n\r\n' });
    expect(received).toEqual(["first\nsecond"]);
    frame({ id: source.id, type: "error" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(api.stream).toHaveBeenLastCalledWith(source.id, "/api/agent/stream?sessionId=one", "17");
    source.close(); expect(remove).toHaveBeenCalledOnce(); expect(api.stop).toHaveBeenCalledWith(source.id);
    frame({ id: source.id, type: "data", data: "data: late\n\n" }); expect(received).toHaveLength(1);
  });

  it("keeps the file workspace adapter on the trusted desktop device bridge", async () => {
    const request = vi.fn(async () => ({ entries: [] }));
    const getWorkspaceGitHead = vi.fn(async () => ({ branch: "feature/preview" }));
    const unsubscribe = vi.fn();
    const subscribe = vi.fn(() => unsubscribe);
    const service = {} as SharedServiceApi;
    const device = {
      fileWorkspaceRequest: request,
      getWorkspaceGitHead,
      onFileWorkspaceEvent: subscribe,
    } as unknown as AgentApi;

    const agentApi = createSharedAgentApi(service, device);
    await agentApi.fileWorkspaceRequest("fs:list", { path: "/workspace" });
    await expect(agentApi.getWorkspaceGitHead!("/workspace", true)).resolves.toEqual({ branch: "feature/preview" });
    expect(getWorkspaceGitHead).toHaveBeenCalledWith("/workspace", true);
    const listener = vi.fn();
    const stop = agentApi.onFileWorkspaceEvent(listener);

    expect(request).toHaveBeenCalledWith("fs:list", { path: "/workspace" });
    expect(subscribe).toHaveBeenCalledWith(listener);
    stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("routes external browser and message link menu actions to the desktop device bridge", async () => {
    const openExternal = vi.fn(async () => ({ ok: true }));
    const showLinkContextMenu = vi.fn(async () => {});
    const service = {} as SharedServiceApi;
    const device = { openExternal, showLinkContextMenu } as unknown as AgentApi;

    const agentApi = createSharedAgentApi(service, device);
    await agentApi.openExternal!("https://example.com/document");
    await agentApi.showLinkContextMenu!("https://example.com/document");

    expect(openExternal).toHaveBeenCalledWith("https://example.com/document");
    expect(showLinkContextMenu).toHaveBeenCalledWith("https://example.com/document");
  });

  it("keeps split-pane website operations on the local native view bridge", async () => {
    const request = vi.fn();
    const taskPageOpen = vi.fn(async () => ({ ok: true }));
    const taskPageSetBounds = vi.fn(async () => ({ ok: true }));
    const taskPageClose = vi.fn(async () => ({ ok: true }));
    const api = createSharedAgentApi({ request } as unknown as SharedServiceApi, { taskPageOpen, taskPageSetBounds, taskPageClose } as unknown as AgentApi);
    await api.taskPageOpen("left", "https://example.com");
    await api.taskPageSetBounds("left", null);
    await api.taskPageClose("left");
    expect(taskPageOpen).toHaveBeenCalledWith("left", "https://example.com");
    expect(taskPageSetBounds).toHaveBeenCalledWith("left", null);
    expect(taskPageClose).toHaveBeenCalledWith("left");
    expect(request).not.toHaveBeenCalled();
  });

  it("keeps artifact file menus on the trusted desktop bridge", async () => {
    const showFileContextMenu = vi.fn(async () => ({ shown: true as const }));
    const request = vi.fn();
    const api = createSharedAgentApi({ request } as unknown as SharedServiceApi, { showFileContextMenu } as unknown as AgentApi);
    await expect(api.showFileContextMenu!("/tmp/Word 优化版.docx")).resolves.toEqual({ shown: true });
    expect(showFileContextMenu).toHaveBeenCalledWith("/tmp/Word 优化版.docx");
    expect(request).not.toHaveBeenCalled();
  });

  it("forwards notification reads and their expected scope through the pinned device operation", async () => {
    const notificationRead = vi.fn(async () => ({ ok: true }));
    const request = vi.fn();
    const api = createSharedAgentApi({ request } as unknown as SharedServiceApi, { notificationRead } as unknown as AgentApi);
    const scope = { serviceId: "service-one", ownerId: "owner-one" };
    await expect(api.notificationRead!("n", scope)).resolves.toEqual({ ok: true });
    expect(notificationRead).toHaveBeenCalledWith("n", scope);
    expect(request).not.toHaveBeenCalled();
  });

  it("carries the selected fork point through the shared server transport", async () => {
    const request = vi.fn(async () => ({ status: 201, body: JSON.stringify({ id: "runtime:codex:fork" }) }));
    const localFork = vi.fn();
    const agentApi = createSharedAgentApi({ request } as unknown as SharedServiceApi, { forkSession: localFork } as unknown as AgentApi);

    await expect(agentApi.forkSession("runtime:codex:source", { turnId: "turn-2" })).resolves.toMatchObject({ id: "runtime:codex:fork" });

    expect(request).toHaveBeenCalledWith("/api/sessions/runtime%3Acodex%3Asource/fork-at", "POST", JSON.stringify({ point: { turnId: "turn-2" } }));
    expect(localFork).not.toHaveBeenCalled();
  });

  it("routes group commands through the shared server instead of the local device bridge", async () => {
    const request = vi.fn(async () => ({ status: 200, body: JSON.stringify([{ id: "group" }]) }));
    const localCollaboration = vi.fn();
    const agentApi = createSharedAgentApi({ request } as unknown as SharedServiceApi, { collaboration: localCollaboration } as unknown as AgentApi);
    await expect(agentApi.collaboration({ action: "groups" })).resolves.toEqual([{ id: "group" }]);
    expect(request).toHaveBeenCalledWith("/api/collaboration", "POST", JSON.stringify({ action: "groups" }));
    expect(localCollaboration).not.toHaveBeenCalled();
  });
});
