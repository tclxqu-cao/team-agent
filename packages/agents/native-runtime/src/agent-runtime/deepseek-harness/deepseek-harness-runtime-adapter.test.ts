/// <reference lib="esnext.array" />
import { describe, expect, it, vi } from "vitest";
import { DeepSeekHarnessRuntimeAdapter } from "./deepseek-harness-runtime-adapter.js";
import { decodeHarnessHistory } from "./deepseek-harness-codec.js";
import { HarnessHttpError, harnessRecord, type HarnessConnection, type HarnessRecord } from "./deepseek-harness-client.js";
import { AsyncEventQueue } from "../transport/async-event-queue.js";
import { RuntimeSessionError } from "../types.js";

const event = (type: string, seq: number, data: HarnessRecord) => ({ type: "event", event: { type, seq, data } });
const assistant = event("assistant/message", 3, { turn: 1, step: 1, message: { role: "assistant", content: [{ type: "reasoning", text: "考虑" }, { type: "text", text: "回答" }] } });
const nativeRow = { sessionId: "native", cwd: "/repo", updatedAt: 1, projections: { values: { title: "Native" } } };
function mockConnection(frames: HarnessRecord[], rows: HarnessRecord[] = [nativeRow]) {
  const close = vi.fn();
  const request = vi.fn(async (method: string, _args?: HarnessRecord): Promise<unknown> => method === "session/list" ? { items: rows } : method === "goals/get" ? null : {});
  const client: HarnessConnection = { request, follow: vi.fn(async () => ({ values: { async *[Symbol.asyncIterator]() { for (const frame of frames) yield frame; } }, close })), dispose: vi.fn(async () => undefined) };
  return { client, close, request };
}
async function run(frames: HarnessRecord[]) {
  const mock = mockConnection([{ type: "snapshot" }, ...frames]);
  const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
  const events = [];
  for await (const item of adapter.run("native", "hello")) events.push(item);
  return { events, ...mock };
}

async function activeHarness(row: HarnessRecord = nativeRow) {
  const mock = mockConnection([], [row]);
  const frames = new AsyncEventQueue<HarnessRecord>();
  frames.push({ type: "snapshot" });
  mock.close.mockImplementation(() => frames.close());
  vi.mocked(mock.client.follow).mockResolvedValue({ values: frames, close: mock.close });
  mock.request.mockImplementation(async method => method === "session/list" ? { items: [row] }
    : method === "subagents/prompt" ? { messageId: "admitted-child-message" } : { accepted: true });
  const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
  const execution = adapter.run("native", "start");
  expect((await execution[Symbol.asyncIterator]().next()).value).toMatchObject({ type: "thinking" });
  return { ...mock, frames, adapter, execution };
}

async function finishHarness(fixture: Awaited<ReturnType<typeof activeHarness>>) {
  fixture.frames.push(event("turn/end", 4, { reason: { kind: "completed" } }));
  for await (const _item of fixture.execution) { /* Finish the existing run. */ }
}

describe("DeepSeek Harness mid-turn steering", () => {
  it("sends active ordinary-session input as steering without starting another follower or cancelling", async () => {
    const fixture = await activeHarness();
    try {
      await expect(fixture.adapter.steer("native", "change direction")).resolves.toBe(true);
      expect(fixture.request).toHaveBeenLastCalledWith("session/prompt", { request: {
        requestId: expect.any(String), sessionId: "native", mode: "steer",
        content: [{ type: "text", text: "change direction" }],
      } });
      expect(fixture.client.follow).toHaveBeenCalledOnce();
      await expect(fixture.adapter.steer("native", "inspect image", undefined, ["data:image/png;base64,iVBORw0KGgoB"])).resolves.toBe(true);
      expect(fixture.request).toHaveBeenLastCalledWith("session/prompt", { request: {
        requestId: expect.any(String), sessionId: "native", mode: "steer", content: [
          { type: "text", text: "inspect image" },
          { type: "image", mediaType: "image/png", data: "iVBORw0KGgoB" },
        ],
      } });
      expect(fixture.request.mock.calls.some(([method]) => method === "session/cancel")).toBe(false);
    } finally { await finishHarness(fixture); }
    await expect(fixture.adapter.steer("native", "after completion")).resolves.toBe(false);
  });

  it("addresses child steering to its direct parent and validates the native message receipt", async () => {
    const fixture = await activeHarness({ ...nativeRow, origin: "subagent", parentSessionId: "parent",
      projections: { values: { subagent: { mode: "continuable" } } } });
    try {
      await expect(fixture.adapter.steer("native", "change child direction")).resolves.toBe(true);
      expect(fixture.request).toHaveBeenLastCalledWith("subagents/prompt", { request: {
        requestId: expect.any(String), parentSessionId: "parent", childSessionId: "native",
        mode: "continuable", delivery: "steer", content: [{ type: "text", text: "change child direction" }],
      } });
      fixture.request.mockImplementation(async method => method === "session/list" ? { items: [
        { ...nativeRow, origin: "subagent", parentSessionId: "parent" },
      ] } : { accepted: true });
      await expect(fixture.adapter.steer("native", "missing message receipt"))
        .rejects.toMatchObject({ code: "NATIVE_PROTOCOL_ERROR" });
    } finally { await finishHarness(fixture); }
  });

  it("refuses idle or empty steering without contacting the native host", async () => {
    const mock = mockConnection([]);
    await expect(new DeepSeekHarnessRuntimeAdapter(mock.client).steer("native", "idle")).resolves.toBe(false);
    expect(mock.request).not.toHaveBeenCalled();
    const fixture = await activeHarness();
    try {
      fixture.request.mockClear();
      await expect(fixture.adapter.steer("native", "  ")).resolves.toBe(false);
      expect(fixture.request).not.toHaveBeenCalled();
    } finally { await finishHarness(fixture); }
  });

  it("keeps failed steering visible and accepts a retry while the same run remains open", async () => {
    const fixture = await activeHarness();
    try {
      let reply: unknown = { accepted: false };
      fixture.request.mockImplementation(async method => method === "session/list" ? { items: [nativeRow] } : reply);
      await expect(fixture.adapter.steer("native", "retry this"))
        .rejects.toMatchObject({ code: "NATIVE_PROTOCOL_ERROR" });
      reply = { accepted: true };
      await expect(fixture.adapter.steer("native", "retry this")).resolves.toBe(true);
      expect(fixture.close).not.toHaveBeenCalled();
    } finally { await finishHarness(fixture); }
  });

  it("does not wake another turn if the run finishes during address discovery", async () => {
    const fixture = await activeHarness();
    let release!: (value: unknown) => void;
    fixture.request.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const steering = fixture.adapter.steer("native", "too late");
    await finishHarness(fixture);
    release({ items: [nativeRow] });
    await expect(steering).resolves.toBe(false);
    expect(fixture.request.mock.calls.filter(([method]) => method === "session/prompt")).toHaveLength(1);
  });
});

describe("DeepSeek Harness native adapter", () => {
  it.each([false, true])("reads the model catalog on current and legacy hosts (legacy: %s)", async legacy => {
    const mock = mockConnection([]);
    const catalog = { groups: [{ id: "magpie", name: "Magpie", models: [
      { id: "group/free-model", name: "free-model", reasoning: { efforts: [{ id: "max" }] } },
    ] }] };
    mock.request.mockImplementation(async method => {
      if (legacy && method === "models/catalog") throw new HarnessHttpError(404);
      return catalog;
    });

    await expect(new DeepSeekHarnessRuntimeAdapter(mock.client).listModels()).resolves.toEqual([
      { id: "group/free-model", displayName: "free-model", providerID: "magpie", providerDisplayName: "Magpie",
        description: undefined, reasoningEfforts: ["max"] },
    ]);
    expect(mock.request.mock.calls).toEqual(legacy
      ? [["models/catalog", {}], ["session/modelCatalog", {}]]
      : [["models/catalog", {}]]);
  });

  it.each([401, 500])("preserves model catalog HTTP errors without falling back (%s)", async status => {
    const mock = mockConnection([]);
    mock.request.mockRejectedValue(new HarnessHttpError(status));

    await expect(new DeepSeekHarnessRuntimeAdapter(mock.client).listModels()).rejects.toMatchObject({ status });
    expect(mock.request.mock.calls).toEqual([["models/catalog", {}]]);
  });

  it.each([false, true])("registers the session in the Harness workspace returned for cwd (created: %s)", async created => {
    const mock = mockConnection([]);
    mock.request.mockImplementation(async method => {
      if (method === "workspace/create") {
        return { workspace: { workspaceId: "harness-workspace", path: "/repo" }, created };
      }
      if (method === "session/create") return { sessionId: "native" };
      if (method === "session/list") return { items: [nativeRow] };
      return {};
    });

    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    await expect(adapter.create({ cwd: "/repo", title: "Created", projectId: "agentroam-project" })).resolves.toMatchObject({
      nativeSessionId: "native", projectId: "agentroam-project", cwd: "/repo",
    });
    expect(mock.request).toHaveBeenNthCalledWith(1, "workspace/create", { request: { path: "/repo" } });
    expect(mock.request).toHaveBeenNthCalledWith(2, "session/create", { request: { workspaceId: "harness-workspace" } });
    expect(mock.request).toHaveBeenCalledWith("session/rename", { request: { sessionId: "native", title: "Created" } });
  });

  it("surfaces workspace registration failure before creating the session", async () => {
    const mock = mockConnection([]);
    mock.request.mockRejectedValueOnce(new Error("Workspace directory unavailable"));
    await expect(new DeepSeekHarnessRuntimeAdapter(mock.client).create({ cwd: "/repo", title: "" }))
      .rejects.toThrow("Workspace directory unavailable");
    expect(mock.request.mock.calls).toEqual([["workspace/create", { request: { path: "/repo" } }]]);
  });

  it("restores a desktop image-only input and keeps missing attachments visible", async () => {
    const attachment = { attachmentId: "original", mediaType: "image/jpeg", width: 1, height: 1, bytes: 4, name: "image.png" };
    const missing = { ...attachment, attachmentId: "deleted", name: "deleted.png" };
    const imageBlock = { type: "image", attachment };
    const mock = mockConnection([{ type: "snapshot", header: { createdAt: 1 }, records: [
      event("user/message", 1, { role: "user", source: { kind: "user" }, content: [imageBlock] }),
      event("user/message", 2, { role: "user", source: { kind: "user" }, content: [
        { type: "text", text: "More images" }, { type: "image", attachment: missing }, imageBlock,
        { type: "image", mediaType: "image/png", data: "iVBORw0KGgoB" },
      ] }),
    ] }]);
    mock.request.mockImplementation(async (method, args) => {
      if (method === "session/list") return { items: [nativeRow] };
      if (method !== "session/attachment") return {};
      const request = harnessRecord(args?.request);
      expect(request.sessionId).toBe("native");
      if (request.attachmentId === "deleted") throw new Error("attachment not found");
      if (request.attachmentId === "original") {
        throw new RuntimeSessionError('typert gateway: session/attachment: wire field "request" failed boundary validation', "NATIVE_PROTOCOL_ERROR");
      }
      expect(request.attachment).toEqual(attachment);
      return { attachment, data: "/9j/AA==" };
    });
    const detail = await new DeepSeekHarnessRuntimeAdapter(mock.client).getSession("native");
    const restored = { type: "image", name: "image.png", dataUrl: "data:image/jpeg;base64,/9j/AA==" };
    expect(detail.messages).toEqual([
      { role: "user", content: "", historyId: "dsh:1", presentation: { nativeMessageId: "dsh:1", attachments: [restored] } },
      { role: "user", content: "More images", historyId: "dsh:2", presentation: { nativeMessageId: "dsh:2", attachments: [
        { type: "image", name: "deleted.png", unavailable: true }, restored,
        { type: "image", name: "图片 3", dataUrl: "data:image/png;base64,iVBORw0KGgoB" },
      ] } },
    ]);
    expect(mock.request.mock.calls.filter(([method]) => method === "session/attachment")).toHaveLength(3);
  });

  it("requests only images in the visible replay with the attachment ID", async () => {
    const picture = (attachmentId: string) => ({ type: "image", attachment: { attachmentId } });
    const replacement = event("user/message", 3, { role: "user", source: { kind: "user" }, content: [picture("current")] });
    const mock = mockConnection([{ type: "snapshot", header: { createdAt: 1 }, records: [
      event("user/message", 1, { role: "user", content: [picture("replaced")] }),
      { ...replacement, event: { ...replacement.event, surfaceOp: { op: "replace", startSeq: 1, endSeq: 1 } } },
      event("user/message", 4, { role: "user", source: { kind: "runtime-context" }, content: [picture("hidden")] }),
    ] }]);
    mock.request.mockImplementation(async method => method === "session/list" ? { items: [nativeRow] }
      : method === "session/attachment" ? { attachment: { attachmentId: "current", mediaType: "image/png" }, data: "iVBORw0KGgoB" } : {});
    const detail = await new DeepSeekHarnessRuntimeAdapter(mock.client).getSession("native");
    expect(detail.messages).toMatchObject([{ historyId: "dsh:3", presentation: { attachments: [
      { name: "图片 1", dataUrl: "data:image/png;base64,iVBORw0KGgoB" },
    ] } }]);
    expect(mock.request.mock.calls.filter(([method]) => method === "session/attachment")).toEqual([
      ["session/attachment", { request: { sessionId: "native", attachmentId: "current" } }],
    ]);
  });

  it("loads subagent history and older pages through its durable direct-parent address", async () => {
    const child = { ...nativeRow, origin: "subagent", parentSessionId: "parent",
      projections: { values: { title: "Research", subagent: { mode: "continuable" } } } };
    const address = { kind: "subagent", parentSessionId: "parent", childSessionId: "native", mode: "continuable" };
    const snapshot = { type: "snapshot", cursor: 3, hasMore: true, header: { createdAt: 1 }, records: [assistant] };
    const mock = mockConnection([snapshot], [child]);
    vi.mocked(mock.client.follow).mockImplementation(async request => {
      // Model the Host rejection that caused the reported empty chat.
      const requestedAddress = harnessRecord(request.address);
      if (requestedAddress.kind !== "subagent" || requestedAddress.parentSessionId !== "parent") {
        throw new Error("subagent Sessions require their durable parent address");
      }
      return { values: { async *[Symbol.asyncIterator]() { yield snapshot; } }, close: mock.close };
    });
    mock.request.mockImplementation(async (method, args) => {
      if (method === "session/list") return { items: [child] };
      if (method === "session/page") {
        expect(args?.request).toMatchObject({ address, throughSeq: 3, beforeSeq: 3 });
        return { records: [event("user/message", 1, { role: "user", content: "Research this" })], hasMore: false };
      }
      return {};
    });
    const detail = await new DeepSeekHarnessRuntimeAdapter(mock.client).getSession("native");
    expect(detail.messages.map(message => message.content)).toEqual(["Research this", "回答"]);
    expect(detail).toMatchObject({ nativeGoalSupported: false, nativeModelSelectionSupported: false });
    expect(detail.parentSessionId).toBe("runtime:deepseek-harness:cGFyZW50");
    expect(mock.client.follow).toHaveBeenCalledWith({ address, maxMessages: 100 });
    expect(mock.close).toHaveBeenCalledOnce();
  });

  it("uses unknown mode for listed children whose descriptor is not yet available", async () => {
    const mock = mockConnection([{ type: "snapshot", header: { createdAt: 1 }, records: [] }],
      [{ ...nativeRow, origin: "subagent", parentSessionId: "parent" }]);
    await new DeepSeekHarnessRuntimeAdapter(mock.client).getSession("native");
    expect(mock.client.follow).toHaveBeenCalledWith({ address: {
      kind: "subagent", parentSessionId: "parent", childSessionId: "native", mode: "unknown",
    }, maxMessages: 100 });
  });

  it("keeps ordinary fork history on the ordinary session address", async () => {
    const mock = mockConnection([{ type: "snapshot", header: { createdAt: 1 }, records: [] }],
      [{ ...nativeRow, parentSessionId: "fork-source" }]);
    const detail = await new DeepSeekHarnessRuntimeAdapter(mock.client).getSession("native");
    expect(detail).toMatchObject({ nativeGoalSupported: true, nativeModelSelectionSupported: true });
    expect(mock.client.follow).toHaveBeenCalledWith({ address: { kind: "session", sessionId: "native" }, maxMessages: 100 });
  });

  it("rejects a child without its parent identity before opening an ordinary follower", async () => {
    const mock = mockConnection([], [{ ...nativeRow, origin: "subagent" }]);
    await expect(new DeepSeekHarnessRuntimeAdapter(mock.client).getSession("native"))
      .rejects.toMatchObject({ code: "NATIVE_PROTOCOL_ERROR", message: expect.stringContaining("父会话地址") });
    expect(mock.client.follow).not.toHaveBeenCalled();
  });

  it("routes child continuation and stop through native subagent controls", async () => {
    const mock = mockConnection([{ type: "snapshot" }, assistant, event("turn/end", 4, { reason: { kind: "completed" } })],
      [{ ...nativeRow, origin: "subagent", parentSessionId: "parent",
        projections: { values: { title: "Research", subagent: { mode: "continuable" } } } }]);
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    const events = [];
    for await (const item of adapter.run("native", "Continue")) events.push(item);
    expect(events.at(-1)).toEqual({ type: "done", finalText: "回答" });
    expect(mock.request).toHaveBeenCalledWith("subagents/prompt", { request: {
      requestId: expect.any(String), parentSessionId: "parent", childSessionId: "native",
      mode: "continuable", delivery: "queue", content: [{ type: "text", text: "Continue" }],
    } });
    expect(mock.client.follow).toHaveBeenCalledWith({ address: {
      kind: "subagent", parentSessionId: "parent", childSessionId: "native", mode: "continuable",
    }, maxMessages: 1, assistantStream: true });
    await adapter.abort("native");
    expect(mock.request).toHaveBeenCalledWith("subagents/interruptByParent", {
      parentSessionId: "parent", childSessionId: "native", mode: "continuable",
    });
    expect(mock.request.mock.calls.some(([method]) => ["session/prompt", "session/cancel"].includes(method))).toBe(false);
  });

  it("keeps one-shot child history readable without offering continuation", async () => {
    const mock = mockConnection([{ type: "snapshot", header: { createdAt: 1 }, records: [assistant] }],
      [{ ...nativeRow, origin: "subagent", parentSessionId: "parent",
        projections: { values: { title: "Research", subagent: { mode: "one-shot" } } } }]);
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    expect((await adapter.getSession("native")).canResume).toBe(false);
    await expect(async () => { for await (const _item of adapter.run("native", "Continue")) { /* Drain. */ } })
      .rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
    expect(mock.request.mock.calls.some(([method]) => method === "subagents/prompt")).toBe(false);
  });

  it("admits only one run when concurrent sends both await address discovery", async () => {
    const mock = mockConnection([{ type: "snapshot" }, assistant, event("turn/end", 4, { reason: { kind: "completed" } })]);
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    const send = async () => { for await (const _item of adapter.run("native", "Continue")) { /* Drain. */ } };
    const results = await Promise.allSettled([send(), send()]);
    expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(results[1]).toMatchObject({ reason: { code: "SESSION_ALREADY_RUNNING" } });
    expect(mock.request.mock.calls.filter(([method]) => method === "session/prompt")).toHaveLength(1);
  });

  it("does not call ordinary goal APIs or activate writers for child controls", async () => {
    const mock = mockConnection([{ type: "snapshot" }], [{ ...nativeRow, origin: "subagent", parentSessionId: "parent" }]);
    mock.request.mockImplementation(async method => {
      if (method === "session/list") return { items: [{ ...nativeRow, origin: "subagent", parentSessionId: "parent" }] };
      if (method.startsWith("goals/")) throw new Error('session "native" is owned by subagent routing');
      return {};
    });
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    expect(await adapter.getNativeGoal("native")).toBeNull();
    await expect(adapter.mutateNativeGoal("native", { action: "create", objective: "Research" }))
      .rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
    expect(mock.client.follow).not.toHaveBeenCalled();
    expect(mock.request.mock.calls.some(([method]) => method.startsWith("goals/"))).toBe(false);
  });

  it("keeps native goal routing errors visible for ordinary sessions", async () => {
    const mock = mockConnection([{ type: "snapshot" }]);
    mock.request.mockImplementation(async method => {
      if (method === "session/list") return { items: [nativeRow] };
      throw new Error("goals/get unavailable");
    });
    await expect(new DeepSeekHarnessRuntimeAdapter(mock.client).getNativeGoal("native"))
      .rejects.toThrow("goals/get unavailable");
    expect(mock.close).toHaveBeenCalledOnce();
  });

  it("preserves ordinary cancellation", async () => {
    const ordinary = mockConnection([]);
    await new DeepSeekHarnessRuntimeAdapter(ordinary.client).abort("native");
    expect(ordinary.request).toHaveBeenCalledWith("session/cancel", { request: { sessionId: "native" } });
  });

  it("keeps child permission values visible without offering ordinary permission writes", async () => {
    const child = { ...nativeRow, origin: "subagent", parentSessionId: "parent",
      projections: { values: { permissions: { currentValue: "read-only" } } } };
    const mock = mockConnection([], [child]);
    mock.request.mockImplementation(async method => method === "session/list" ? { items: [child] }
      : method === "permissionPresets/catalog" ? { options: [{ value: "read-only" }] } : {});
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    expect((await adapter.discoverSessions())[0].nativePermissions).toEqual({ currentValue: "read-only", options: [] });
    await expect(adapter.setNativePermissionPreset("native", "read-only"))
      .rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
    expect(mock.request.mock.calls.some(([method]) => method === "commands/execute")).toBe(false);
  });

  it("rejects child model overrides before opening a stream or submitting a prompt", async () => {
    const mock = mockConnection([], [{ ...nativeRow, origin: "subagent", parentSessionId: "parent" }]);
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    await expect(async () => {
      for await (const _item of adapter.run("native", "Continue", undefined, undefined, undefined,
        { model: { id: "deepseek-v4-pro" } })) { /* Drain. */ }
    }).rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
    expect(mock.client.follow).not.toHaveBeenCalled();
    expect(mock.request.mock.calls.some(([method]) => ["session/selectModel", "subagents/prompt"].includes(method))).toBe(false);
  });

  it("derives pageable workspaces without treating unloaded agents as external writers", async () => {
    const mock = mockConnection([]);
    mock.request.mockImplementation(async () => ({ items: [
      { sessionId: "a", cwd: "/repo/a", updatedAt: 30, agentAvailable: false },
      { sessionId: "b", cwd: "/repo/b", updatedAt: 20 },
      { sessionId: "c", cwd: "/repo/a/", updatedAt: 10 },
    ] }));
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    const first = await adapter.listWorkspaces({ limit: 1 });
    expect(first.data[0]).toMatchObject({ name: "a", roots: ["/repo/a"], source: "derived" });
    const second = await adapter.listWorkspaces({ limit: 1, cursor: first.nextCursor });
    expect(second.data[0].name).toBe("b");
    expect(second.nextCursor).toBeNull();
    const sessions = await adapter.listWorkspaceSessions(first.data[0].workspaceId, { limit: 1 });
    expect(sessions.data[0]).toMatchObject({ nativeSessionId: "a", projectId: first.data[0].workspaceId, occupancy: "available", canResume: true });
    expect((await adapter.listWorkspaceSessionsByPath("/repo/a", { cursor: sessions.nextCursor })).data[0].nativeSessionId).toBe("c");
  });

  it("writes advertised native permissions and requires the durable projection to confirm them", async () => {
    const mock = mockConnection([{ type: "snapshot", cursor: 0, records: [], header: { createdAt: 1 } }]);
    let preset = "workspace-write";
    mock.request.mockImplementation(async (method, args?: HarnessRecord) => {
      if (method === "permissionPresets/catalog") return { options: ["read-only", "workspace-write", "danger-full-access"].map(value => ({ value, name: value })) };
      if (method === "session/list") return { items: [{ sessionId: "native", updatedAt: 1, agentAvailable: false, projections: { values: { permissions: { currentValue: preset } } } }] };
      if (method === "commands/execute") { preset = String(args?.line).split(" ")[1]; return { result: { kind: "success" } }; }
      return {};
    });
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    expect((await adapter.setNativePermissionPreset("native", "read-only")).nativePermissions?.currentValue).toBe("read-only");
    expect(mock.request).toHaveBeenCalledWith("commands/execute", { agentId: "native", line: "/permission read-only", submittedAttachments: [] });
    await expect(adapter.setNativePermissionPreset("native", "full-access")).rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
    await expect(adapter.setNativePermissionPreset("native", "read-only\n/goal injected")).rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
    mock.request.mockImplementation(async method => {
      if (method === "permissionPresets/catalog") return { options: [{ value: "workspace-write" }] };
      if (method === "session/list") return { items: [{ sessionId: "native", updatedAt: 1, projections: { values: { permissions: { currentValue: "read-only" } } } }] };
      return { result: { kind: "success" } };
    });
    await expect(adapter.setNativePermissionPreset("native", "workspace-write")).rejects.toThrow("未确认权限更新");
  });

  it("switches permissions on the shared Host while another client is running the session", async () => {
    const mock = mockConnection([{ type: "snapshot" }]);
    let preset = "workspace-write";
    mock.request.mockImplementation(async (method, args?: HarnessRecord) => {
      if (method === "permissionPresets/catalog") return { options: [{ value: "read-only" }] };
      if (method === "commands/execute") { preset = String(args?.line).split(" ")[1]; return { result: { kind: "success" } }; }
      return { items: [{ sessionId: "native", updatedAt: 1, running: true, projections: { values: { permissions: { currentValue: preset } } } }] };
    });
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    await expect(adapter.setNativePermissionPreset("native", "read-only")).resolves.toMatchObject({ nativePermissions: { currentValue: "read-only" }, status: "running" });
    expect(mock.request.mock.calls.some(([method]) => method === "session/cancel")).toBe(false);
  });

  it("reads native goal activation and edits the exact advertised revision without submitting a prompt", async () => {
    const mock = mockConnection([{ type: "snapshot" }]);
    let goal = { id: "goal-native", revision: 3, objective: "old", phase: "active", activation: "disarmed", roundsStarted: 2, maxGoalRounds: 5, createdAt: 1, updatedAt: 2 };
    mock.request.mockImplementation(async (method, args?: HarnessRecord) => {
      if (method === "session/list") return { items: [nativeRow] };
      if (method === "goals/get") return goal;
      if (method === "goals/edit") { goal = { ...goal, revision: 4, ...args?.request as object }; return goal; }
      return {};
    });
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    expect(await adapter.getNativeGoal("native")).toMatchObject({ phase: "active", activation: "disarmed", roundsStarted: 2 });
    expect(await adapter.mutateNativeGoal("native", { action: "edit", ref: { id: goal.id, revision: 3 }, objective: "new", maxGoalRounds: 8 })).toMatchObject({ revision: 4, objective: "new", maxGoalRounds: 8 });
    expect(mock.request).toHaveBeenCalledWith("goals/edit", { agentId: "native", ref: { id: "goal-native", revision: 3 }, request: { objective: "new", maxGoalRounds: 8 } });
    expect(mock.request.mock.calls.some(([method]) => method === "session/prompt")).toBe(false);
  });

  it("uses native create and lifecycle APIs, preserving blocked reasons and clear tombstones", async () => {
    const mock = mockConnection([{ type: "snapshot" }]);
    let goal: HarnessRecord | undefined;
    mock.request.mockImplementation(async (method) => {
      if (method === "session/list") return { items: [nativeRow] };
      if (method === "goals/create") { goal = { id: "g", revision: 1, objective: "finish", phase: "active", activation: "armed", roundsStarted: 0, maxGoalRounds: 4, createdAt: 1, updatedAt: 1 }; return { ref: { id: "g", revision: 1 } }; }
      if (method === "goals/pause") goal = { ...goal, revision: 2, phase: "paused", activation: "disarmed" };
      if (method === "goals/resume") goal = { ...goal, revision: 3, phase: "blocked", activation: "disarmed", blockedReason: { code: "round-limit", message: "轮数耗尽" } };
      if (method === "goals/clear") goal = undefined;
      return goal;
    });
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    expect(await adapter.getNativeGoal("native")).toBeNull();
    expect(await adapter.mutateNativeGoal("native", { action: "create", objective: "finish", maxGoalRounds: 4 })).toMatchObject({ activation: "armed", maxGoalRounds: 4 });
    expect(await adapter.mutateNativeGoal("native", { action: "pause", ref: { id: "g", revision: 1 } })).toMatchObject({ phase: "paused" });
    expect(await adapter.mutateNativeGoal("native", { action: "resume", ref: { id: "g", revision: 2 } })).toMatchObject({ phase: "blocked", blockedReason: { message: "轮数耗尽" } });
    expect(await adapter.mutateNativeGoal("native", { action: "clear", ref: { id: "g", revision: 3 } })).toBeNull();
    expect(mock.close).toHaveBeenCalledTimes(5);
  });

  it("does not report a mutation as successful when the native RPC rejects it", async () => {
    const mock = mockConnection([{ type: "snapshot" }]);
    mock.request.mockImplementation(async method => {
      if (method === "session/list") return { items: [nativeRow] };
      throw new Error("GOAL_STALE_REVISION");
    });
    await expect(new DeepSeekHarnessRuntimeAdapter(mock.client).mutateNativeGoal("native", { action: "pause", ref: { id: "g", revision: 1 } })).rejects.toThrow("GOAL_STALE_REVISION");
    expect(mock.close).toHaveBeenCalledOnce();
  });

  it.each([true, false])("does not duplicate streamed text when committed message precedes end: %s", async (messageFirst) => {
    const live = (frame: HarnessRecord) => ({ type: "assistant-stream", frame: { attemptId: "attempt", ...frame } });
    const end = live({ type: "end", outcome: { kind: "committed", seq: 3 } });
    const { events, close } = await run([
      live({ type: "start", turn: 1, step: 1 }),
      live({ type: "chunk", chunk: { type: "reasoning-delta", text: "考虑", index: 0 } }),
      live({ type: "chunk", chunk: { type: "text-delta", text: "回答", index: 1 } }),
      ...(messageFirst ? [assistant, end] : [end, assistant]),
      event("turn/end", 4, { reason: { kind: "completed" } }),
    ]);
    expect(events.filter(item => item.type === "text_chunk").map(item => item.text).join("")).toBe("回答");
    expect(events.filter(item => item.type === "reasoning_summary_delta").map(item => item.delta).join("")).toBe("考虑");
    expect(events.at(-1)).toEqual({ type: "done", finalText: "回答" });
    expect(events.some(item => item.type === "error")).toBe(false);
    expect(close).toHaveBeenCalledOnce();
  });

  it("preserves text if only reasoning streamed, and surfaces structured credential errors", async () => {
    const { events } = await run([assistant, event("turn/end", 4, { reason: { kind: "error", error: { code: "MISSING_CREDENTIAL", message: "No API key" } } })]);
    expect(events).toContainEqual({ type: "text_chunk", text: "回答" });
    expect(events).toContainEqual({ type: "error", message: "No API key" });
  });

  it("clears ownership and closes the stream after a broken run", async () => {
    const mock = mockConnection([{ type: "snapshot" }]);
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    await expect(async () => { for await (const _item of adapter.run("native", "hello")) { /* Drain. */ } }).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
    expect(mock.close).toHaveBeenCalledOnce();
    expect((await adapter.discoverSessions())[0].occupancy).toBe("available");
    expect(mock.request).toHaveBeenCalledWith("session/list", { _request: {} });
  });

  it("maps native cancellation to an aborted turn", async () => {
    const { events } = await run([event("turn/end", 2, { reason: { kind: "aborted" } })]);
    expect(events).toContainEqual({ type: "turn_aborted" });
    expect(events.some(item => item.type === "error")).toBe(false);
  });

  it("replays surface replacements and associates tool calls with the native assistant message", () => {
    const records = [
      event("assistant/message", 1, { turn: 1, step: 1, message: { role: "assistant", content: "old" } }),
      { type: "event", event: { type: "assistant/message", seq: 2, surfaceOp: { op: "replace", startSeq: 1, endSeq: 1 }, data: { turn: 1, step: 1, message: { role: "assistant", content: "new" } } } },
      event("tool/call", 3, { turn: 1, step: 1, callId: "call", name: "bash", arguments: "{\"command\":\"pwd\"}" }),
      event("tool/result", 4, { message: { role: "tool", toolCallId: "call", content: "result" } }),
    ];
    const history = decodeHarnessHistory(records);
    expect(history.messages.map(item => item.content)).toEqual(["new", "result"]);
    expect(history.messages[0].toolCalls?.[0]).toMatchObject({ id: "call", name: "bash", arguments: { command: "pwd" } });
    expect(history.events).toHaveLength(2);
  });
});

describe("Harness native modes", () => {
  const presets = ["standard", "ptc", "minimal", "cordis"].map(id => ({ id }));
  it("loads the native four-mode roster and confirms a blank-session selection", async () => {
    let selected = "standard";
    const mock = mockConnection([{ type: "snapshot" }]);
    mock.request.mockImplementation(async (method, args) => {
      if (method === "agentPresets/list") return { presets };
      if (method === "session/list") return { items: [{ ...nativeRow, blank: true, projections: { values: { agentPreset: selected } } }] };
      if (method === "agentPresets/select") { selected = String(args?.agentPreset); return selected; }
      return {};
    });
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    expect((await adapter.discoverSessions())[0].nativeMode).toMatchObject({ currentValue: "standard", canChange: true, options: [
      {value:"standard",label:"标准模式"}, {value:"ptc",label:"PTC 模式"}, {value:"minimal",label:"极简模式"}, {value:"cordis",label:"创作模式"},
    ] });
    expect((await adapter.setNativeMode("native", "cordis")).nativeMode?.currentValue).toBe("cordis");
    expect(mock.request).toHaveBeenCalledWith("agentPresets/select", { agentId: "native", agentPreset: "cordis" });
  });
  it("rejects started sessions and unsupported modes without calling the native writer", async () => {
    const mock = mockConnection([]);
    mock.request.mockImplementation(async method => method === "agentPresets/list" ? { presets } : method === "session/list" ? { items: [{ ...nativeRow, blank: false }] } : {});
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    await expect(adapter.setNativeMode("native", "ptc")).rejects.toMatchObject({code:"OPERATION_NOT_SUPPORTED"});
    mock.request.mockImplementation(async method => method === "agentPresets/list" ? { presets } : method === "session/list" ? { items: [{ ...nativeRow, blank: true }] } : {});
    await expect(adapter.setNativeMode("native", "unknown")).rejects.toMatchObject({code:"OPERATION_NOT_SUPPORTED"});
    expect(mock.request.mock.calls.some(([method]) => method === "agentPresets/select")).toBe(false);
  });
});

describe("DeepSeek Harness follow recovery", () => {
  const start = event("turn/start", 0, { turn: 1 });
  const call = event("tool/call", 1, { turn: 1, callId: "c", name: "example" });
  const result = event("tool/result", 2, { turn: 1, message: { role: "tool", toolCallId: "c", content: "ok" } });
  const end = event("turn/end", 4, { turn: 1, reason: "completed" });
  const snapshot = (cursor: number, records: HarnessRecord[]) => ({ type: "snapshot", header: { id: "native" }, cursor, records });
  function fixture(initial: HarnessRecord[], next: HarnessRecord[]) {
    const mock = mockConnection(next);
    vi.mocked(mock.client.follow).mockResolvedValueOnce({ close: mock.close, values: { async *[Symbol.asyncIterator]() {
      yield snapshot(-1, []);
      yield* initial;
      throw new RuntimeSessionError("disconnected", "RUNTIME_UNAVAILABLE");
    } } });
    mock.request.mockImplementation(async method => method === "session/list" ? { items: [nativeRow] }
      : method === "session/page" ? { records: [start, call, result] } : { accepted: true });
    const adapter = new DeepSeekHarnessRuntimeAdapter(mock.client);
    return { ...mock, adapter, source: adapter.run("native", "once") };
  }

  it("recovers a turn completed offline across pages, including the missed tool result", async () => {
    const f = fixture([start, call], [{ ...snapshot(4, [assistant, end]), hasMore: true }]);
    const events = await Array.fromAsync(f.source);
    expect(events.filter(e => e.type === "tool_call")).toHaveLength(1);
    expect(events.filter(e => e.type === "tool_result")).toHaveLength(1);
    expect(events.at(-1)).toEqual({ type: "done", finalText: "回答" });
    expect(f.request).toHaveBeenCalledWith("session/page", { request: expect.objectContaining({ throughSeq: 4, beforeSeq: 3 }) });
    expect(f.request.mock.calls.filter(([m]) => m === "session/prompt")).toHaveLength(1);
    expect(f.close).toHaveBeenCalledTimes(2);
  });

  it("deduplicates replay and reconciles a partial live answer against the commit", async () => {
    const live = (frame: HarnessRecord) => ({ type: "assistant-stream", frame: { attemptId: "a", ...frame } });
    const f = fixture([start, call, result, live({ type: "start", step: 1, turn: 1 }),
      live({ type: "chunk", chunk: { type: "text-delta", text: "回" } })],
      [snapshot(2, [result]), result, live({ type: "chunk", chunk: { type: "text-delta", text: "答" } }), assistant, end]);
    const events = await Array.fromAsync(f.source);
    expect(events.flatMap(e => e.type === "text_chunk" ? [e.text] : []).join("")).toBe("回答");
    expect(events.filter(e => e.type === "tool_result")).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("done");
  });

  it.each([{ ...snapshot(1, [call]), header: { id: "wrong" } }, snapshot(4, [end]), snapshot(-1, [])])(
    "rejects a foreign, incomplete or regressed snapshot", async bad => {
      const f = fixture([start], [bad]);
      await expect(Array.fromAsync(f.source)).rejects.toMatchObject({ code: "NATIVE_PROTOCOL_ERROR" });
      expect(f.client.follow).toHaveBeenCalledTimes(2);
      expect(f.request.mock.calls.filter(([m]) => m === "session/prompt")).toHaveLength(1);
    });

  it("cancels during recovery without opening another follower or reporting success", async () => {
    const f = fixture([start], []);
    const iterator = f.source[Symbol.asyncIterator]();
    expect((await iterator.next()).value.type).toBe("thinking");
    expect((await iterator.next()).value.phase).toBe("retry");
    const next = iterator.next();
    await f.adapter.abort("native");
    expect((await next).value.type).toBe("turn_aborted");
    expect((await iterator.next()).done).toBe(true);
    expect(f.client.follow).toHaveBeenCalledOnce();
    expect(f.request).toHaveBeenCalledWith("session/cancel", { request: { sessionId: "native" } });
  });
});
