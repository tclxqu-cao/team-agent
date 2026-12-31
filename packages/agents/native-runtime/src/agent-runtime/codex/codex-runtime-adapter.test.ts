import { parseExplicitSkillInvocation } from "./session/codex-session-format.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as filesystem from "node:fs/promises";
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { cleanEngineHistory, HANDOFF_INPUT_SEPARATOR, paginateSessionHistory } from "@agent/core";
import {
  CodexRuntimeAdapter,
  codexProgressNotificationToEvent,
  codexReasoningNotificationToEvent,
  codexThreadStatusToSessionStatus,
  codexTurnPermissionOptions,
  codexTurnsToMessages,
  normalizeCodexUserText,
  resolveCodexHome,
} from "./codex-runtime-adapter.js";
import { appendPromptUpload } from "../attachments/prompt-uploads.js";
import { CodexRolloutCommentaryReader } from "./history/codex-rollout-activity.js";
import * as nativeProcesses from "../transport/native-processes.js";
import { RuntimeSessionError } from "../types.js";
import type { CodexDesktopTools } from "./desktop/codex-desktop-tools.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

describe("Codex compaction feedback", () => {
  it("restores a compaction marker without hiding the following user message", async () => {
    const messages = await codexTurnsToMessages([{ id: "turn", status: "completed", items: [
      { id: "compact", type: "contextCompaction" },
      { id: "user", type: "userMessage", content: [{ type: "text", text: "啥问题 超时" }] },
      { id: "answer", type: "agentMessage", text: "是事务超时" },
    ] }]);
    expect(messages.map(message => [message.role, message.name, message.content])).toEqual([
      ["assistant", "__compaction_checkpoint__", JSON.stringify({ summary: "上下文已压缩" })],
      ["user", undefined, "啥问题 超时"],
      ["assistant", undefined, "是事务超时"],
    ]);
  });

  it("reports actual start and completion notifications", () => {
    for (const [method, label, status] of [
      ["item/started", "正在压缩上下文", "running"],
      ["item/completed", "上下文已压缩", "completed"],
    ]) {
      expect(codexProgressNotificationToEvent({ method, params: { item: { type: "contextCompaction", id: "compact-1" } } })).toMatchObject({
        type: "runtime_progress", progressId: "context-compaction", itemId: "compact-1", label, status,
      });
    }
  });
});

describe("Codex explicit skills", () => {
  it("maps slash skills to native names while reserving built-in commands", () => {
    expect(parseExplicitSkillInvocation("/frontend-design build it")).toEqual({
      name: "frontend-design",
      rest: "build it",
    });
    expect(parseExplicitSkillInvocation("/goal finish it")).toBeNull();
    expect(parseExplicitSkillInvocation("plain text")).toBeNull();
    expect(parseExplicitSkillInvocation("$frontend-design build it")).toEqual({
      name: "frontend-design", rest: "build it",
    });
  });
});

const temporaryDirectories: string[] = [];

describe("Codex session status mapping", () => {
  it("keeps execution status independent from writer-lock ownership", () => {
    expect(codexThreadStatusToSessionStatus("idle")).toBe("idle");
    expect(codexThreadStatusToSessionStatus("notLoaded")).toBe("idle");
    expect(codexThreadStatusToSessionStatus("unknown-state")).toBe("idle");
    expect(codexThreadStatusToSessionStatus("active")).toBe("running");
    expect(codexThreadStatusToSessionStatus("systemError")).toBe("failed");
    expect(codexThreadStatusToSessionStatus("idle", true)).toBe("running");
    expect(codexThreadStatusToSessionStatus("idle", false, true)).toBe("running");
    expect(codexThreadStatusToSessionStatus("idle", false, false)).toBe("idle");
  });
});

describe("Codex home and Windows occupancy", () => {
  it("honors CODEX_HOME and falls back to the user home", () => {
    expect(resolveCodexHome({ CODEX_HOME: " /custom/codex " }, "/users/test"))
      .toBe(resolve("/custom/codex"));
    expect(resolveCodexHome({}, "/users/test")).toBe(resolve("/users/test/.codex"));
  });

  it("reports launcher setup failures without falling back to another Codex", async () => {
    const request = vi.fn();
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: () => () => undefined,
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request,
      } as never,
      environment: { AGENT_CODEX_RUNTIME_ERROR: "managed Codex download failed" },
    });

    await expect(adapter.health()).resolves.toMatchObject({
      available: false,
      error: "managed Codex download failed",
    });
    await expect(adapter.discoverSessions()).rejects.toMatchObject({
      code: "RUNTIME_UNAVAILABLE",
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { activity: "running" as const, occupancy: "owned-externally", status: "running", canResume: false },
    { activity: "idle" as const, occupancy: "available", status: "idle", canResume: true },
  ])("projects a Windows $activity rollout without lsof as $occupancy", async (expected) => {
    const path = "D:\\project\\.codex\\rollout.jsonl";
    const thread = {
      id: `cx-${expected.activity}`,
      parentThreadId: null,
      preview: "Windows Desktop session",
      name: null,
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path,
      cwd: "D:\\project",
      source: "desktop",
      turns: [],
    };
    const request = vi.fn(async (method: string) => {
      if (method === "thread/list") return { data: [thread], nextCursor: null };
      throw new Error(`unexpected request: ${method}`);
    });
    const client = {
      onNotification: () => () => undefined,
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request,
      restart: async () => undefined,
      dispose: async () => undefined,
    };
    const readMany = vi.fn(async (paths: Iterable<string>) => {
      expect([...paths]).toEqual([path]);
      return new Map([[path, expected.activity]]);
    });
    const adapter = new CodexRuntimeAdapter({
      client: client as never,
      discoveryClient: client as never,
      platform: "win32",
      sessionRoot: "C:\\Users\\test\\.codex\\sessions",
      rolloutActivityReader: { readMany },
    });

    await expect(adapter.discoverSessions()).resolves.toEqual([
      expect.objectContaining({
        nativeSessionId: thread.id,
        occupancy: expected.occupancy,
        status: expected.status,
        canResume: expected.canResume,
      }),
    ]);
    expect(request).toHaveBeenCalledWith("thread/list", expect.objectContaining({
      modelProviders: [],
      sortKey: "recency_at",
      sortDirection: "desc",
    }));
  });
});

describe("Codex shared backend occupancy", () => {
  it.each([
    { mode: "shared", nativeStatus: "idle", available: true },
    { mode: "desktop", nativeStatus: "idle", available: true },
    { mode: "shared", nativeStatus: "active", available: true },
    { mode: "shared", nativeStatus: "systemError", available: true },
    { mode: "shared", nativeStatus: "notLoaded", available: false },
    { mode: "shared", nativeStatus: "unknown-state", available: false },
    { mode: "standalone", nativeStatus: "idle", available: false },
  ].flatMap((scenario) => ["darwin", "win32"].map((platform) => ({ ...scenario, platform }))))(
    "preserves occupancy for $mode/$nativeStatus on $platform across list and detail reads",
    async ({ mode, nativeStatus, available, platform }) => {
      const path = "/tmp/codex-shared-rollout.jsonl";
      const thread = {
        id: "shared-thread", parentThreadId: null, preview: "Desktop thread", name: null,
        createdAt: 1_788_220_800, updatedAt: 1_788_220_800,
        status: { type: nativeStatus }, path, cwd: "/work", source: "desktop", turns: [],
      };
      const openFiles = vi.spyOn(nativeProcesses, "listOpenSessionFiles")
        .mockResolvedValue(new Set([path]));
      try {
        const request = vi.fn(async (method: string) => {
          if (method === "thread/list") return { data: [thread], nextCursor: null };
          if (method === "thread/read") return { thread };
          if (method === "thread/turns/list") return { data: [], nextCursor: null };
          if (method === "project/list") return {
            data: [{ id: "project", name: "Work", roots: [{ path: "/work" }], position: 0, updatedAt: 1 }],
            nextCursor: null,
          };
          throw new Error(`unexpected request: ${method}`);
        });
        const client = {
          mode, pid: 321, request,
          onNotification: () => () => undefined,
          onExit: () => () => undefined,
          setServerRequestHandler: () => undefined,
          restart: async () => undefined,
        };
      const discoveryClient = { ...client };
      const adapter = new CodexRuntimeAdapter({
        client: client as never, discoveryClient: discoveryClient as never, platform: platform as NodeJS.Platform,
          rolloutActivityReader: { readMany: async () => new Map([[path, "running" as const]]) },
        });
        const expected = {
          occupancy: available ? "available" : "owned-externally",
          canResume: available,
          status: !available || nativeStatus === "active" ? "running" : nativeStatus === "systemError" ? "failed" : "idle",
        };
        expect((await adapter.discoverSessions())[0]).toMatchObject(expected);
        expect((await adapter.listWorkspaceSessions("project")).data[0]).toMatchObject(expected);
        expect((await adapter.listWorkspaceSessionsByPath("/work")).data[0]).toMatchObject(expected);
        expect(await adapter.getSession(thread.id)).toMatchObject(expected);
        expect(await adapter.getSessionPaged(thread.id, { view: "core", limit: 1 })).toMatchObject(expected);
      if (mode === "shared" && nativeStatus === "idle") {
        discoveryClient.mode = "standalone";
        expect((await adapter.listWorkspaceSessionsByPath("/work")).data[0])
          .toMatchObject({ occupancy: "owned-externally", canResume: false });
        expect(await adapter.getSession(thread.id)).toMatchObject(expected);
      }
        expect(request.mock.calls.every(([method]) => !["thread/resume", "thread/unsubscribe"].includes(method))).toBe(true);
      } finally {
        openFiles.mockRestore();
      }
    },
  );
});

describe("Codex project workspace index", () => {
  it("uses native project identity, names, and position order and refreshes after project changes", async () => {
    let notify: (message: any) => void = () => undefined;
    let revision = 0;
    const request = vi.fn(async (method: string) => {
      if (method !== "project/list") throw new Error(`unexpected request: ${method}`);
      revision += 1;
      return {
        data: [
          { id: "project-b", name: revision === 1 ? "Beta" : "Beta renamed", roots: [{ path: "/beta" }], position: 20, updatedAt: revision },
          { id: "project-a", name: "Alpha", roots: [{ path: "/alpha" }], position: 10, updatedAt: revision },
        ],
        nextCursor: null,
      };
    });
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: (handler: typeof notify) => { notify = handler; return () => undefined; },
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request: vi.fn(),
      } as never,
      discoveryClient: {
        request,
        restart: async () => undefined,
        dispose: async () => undefined,
      } as never,
    });

    const first = await adapter.listWorkspaces();
    expect(first.data.map(({ workspaceId, name, order }) => [workspaceId, name, order])).toEqual([
      ["project-b", "Beta", 20],
      ["project-a", "Alpha", 10],
    ]);

    notify({ method: "project/changed", params: { projectId: "project-b", changeType: "updated" } });
    const refreshed = await adapter.listWorkspaces();
    expect(refreshed.data[0]).toMatchObject({ workspaceId: "project-b", name: "Beta renamed" });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("queries native project sessions by roots so unassigned Desktop threads remain visible", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-project-index-"));
    temporaryDirectories.push(root);
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const thread = {
      id: "thread-1",
      parentThreadId: null,
      preview: "project session",
      name: null,
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: null,
      cwd: root,
      source: "desktop",
      turns: [],
      projectId: "project-1",
    };
    const unassignedThread = {
      ...thread,
      id: "thread-unassigned",
      name: "unassigned Desktop thread",
      projectId: null,
    };
    const discoveryClient = {
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "project/list") {
          return { data: [{ id: "project-1", name: "Repo", roots: [{ path: root }], position: 0, updatedAt: 1 }], nextCursor: null };
        }
        if (method === "thread/list") return { data: [unassignedThread, thread], nextCursor: null };
        throw new Error(`unexpected request: ${method}`);
      },
      restart: async () => undefined,
      dispose: async () => undefined,
    };
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: () => () => undefined,
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request: vi.fn(),
      } as never,
      discoveryClient: discoveryClient as never,
      sessionRoot: root,
      rolloutActivityReader: { readMany: async () => new Map() },
    });

    await adapter.listWorkspaces();
    await expect(adapter.listWorkspaceSessions("project-1")).resolves.toMatchObject({
      data: [
        expect.objectContaining({ nativeSessionId: "thread-unassigned" }),
        expect.objectContaining({ nativeSessionId: "thread-1" }),
      ],
    });
    expect(requests.find((entry) => entry.method === "thread/list")?.params).toMatchObject({
      cwd: [root],
      modelProviders: [],
      sortKey: "recency_at",
      sortDirection: "desc",
    });
    expect(requests.find((entry) => entry.method === "thread/list")?.params).not.toHaveProperty("projectId");
  });

  it("preserves authoritative recency order when updated timestamps imply another order", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-recency-order-"));
    temporaryDirectories.push(root);
    const thread = (id: string, updatedAt: number) => ({
      id,
      parentThreadId: null,
      preview: id,
      name: id,
      createdAt: 1_788_220_800,
      updatedAt,
      status: { type: "idle" },
      path: null,
      cwd: root,
      source: "desktop",
      turns: [],
    });
    const discoveryClient = {
      mode: "shared" as const,
      request: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method !== "thread/list") throw new Error(`unexpected request: ${method}`);
        expect(params).toMatchObject({ sortKey: "recency_at", sortDirection: "desc" });
        return {
          data: [thread("recency-first", 100), thread("recency-second", 300)],
          nextCursor: null,
        };
      }),
      restart: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
    };
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: () => () => undefined,
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request: vi.fn(),
      } as never,
      discoveryClient: discoveryClient as never,
      sessionRoot: root,
      rolloutActivityReader: { readMany: async () => new Map() },
    });

    const page = await adapter.listWorkspaceSessionsByPath(root, { refresh: true });

    expect(page.data.map((session) => session.nativeSessionId)).toEqual([
      "recency-first",
      "recency-second",
    ]);
    expect(discoveryClient.restart).not.toHaveBeenCalled();
  });

  it("queries imported workspace sessions by cwd without a project ID", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-imported-index-"));
    temporaryDirectories.push(root);
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const discoveryClient = {
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "thread/list") return { data: [], nextCursor: null };
        throw new Error(`unexpected request: ${method}`);
      },
      restart: async () => undefined,
      dispose: async () => undefined,
    };
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: () => () => undefined,
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request: vi.fn(),
      } as never,
      discoveryClient: discoveryClient as never,
      sessionRoot: root,
      rolloutActivityReader: { readMany: async () => new Map() },
    });

    await adapter.listWorkspaceSessionsByPath(root, { limit: 25 });

    expect(requests[0]).toEqual({
      method: "thread/list",
      params: {
        cursor: null,
        limit: 25,
        modelProviders: [],
        sortKey: "recency_at",
        sortDirection: "desc",
        cwd: [root],
      },
    });
  });

  it("refreshes native titles through discovery without restarting execution", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-discovery-refresh-"));
    temporaryDirectories.push(root);
    let requestCount = 0;
    const executionRestart = vi.fn(async () => undefined);
    const discoveryRestart = vi.fn(async () => undefined);
    const thread = (refreshed: boolean) => ({
      id: "thread-refresh",
      parentThreadId: null,
      preview: "stale preview",
      name: refreshed ? "current native title" : null,
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: null,
      cwd: root,
      source: "desktop",
      turns: [],
    });
    const executionClient = {
      onNotification: () => () => undefined,
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: vi.fn(),
      restart: executionRestart,
      dispose: vi.fn(async () => undefined),
    };
    const discoveryClient = {
      mode: "shared" as const,
      request: vi.fn(async (method: string) => {
        if (method === "thread/list") {
          requestCount += 1;
          return { data: [thread(requestCount > 1)], nextCursor: null };
        }
        throw new Error(`unexpected request: ${method}`);
      }),
      restart: discoveryRestart,
      dispose: vi.fn(async () => undefined),
    };
    const adapter = new CodexRuntimeAdapter({
      client: executionClient as never,
      discoveryClient: discoveryClient as never,
      sessionRoot: root,
      rolloutActivityReader: { readMany: async () => new Map() },
    });

    await expect(adapter.listWorkspaceSessionsByPath(root)).resolves.toMatchObject({
      data: [expect.objectContaining({ title: "stale preview" })],
    });
    await expect(adapter.listWorkspaceSessionsByPath(root, { refresh: true })).resolves.toMatchObject({
      data: [expect.objectContaining({ title: "current native title" })],
    });

    expect(discoveryRestart).not.toHaveBeenCalled();
    expect(executionRestart).not.toHaveBeenCalled();
    expect(discoveryClient.request).toHaveBeenLastCalledWith("thread/list", expect.objectContaining({
      sortKey: "recency_at",
      sortDirection: "desc",
    }));
  });

  it("does not restart discovery for cursor continuation pages", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-discovery-cursor-"));
    temporaryDirectories.push(root);
    const discoveryRestart = vi.fn(async () => undefined);
    const discoveryClient = {
      mode: "shared" as const,
      request: vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method !== "thread/list") throw new Error(`unexpected request: ${method}`);
        return { data: [], nextCursor: params.cursor ? null : "page-2" };
      }),
      restart: discoveryRestart,
      dispose: vi.fn(async () => undefined),
    };
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: () => () => undefined,
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request: vi.fn(),
      } as never,
      discoveryClient: discoveryClient as never,
      sessionRoot: root,
      rolloutActivityReader: { readMany: async () => new Map() },
    });

    await adapter.listWorkspaceSessionsByPath(root, { refresh: true, limit: 1 });
    await adapter.listWorkspaceSessionsByPath(root, { refresh: true, cursor: "page-2", limit: 1 });

    expect(discoveryRestart).not.toHaveBeenCalled();
    expect(discoveryClient.request).toHaveBeenNthCalledWith(2, "thread/list", expect.objectContaining({
      cursor: "page-2",
      modelProviders: [],
      sortKey: "recency_at",
    }));
  });

  it("reuses one shared discovery transport across concurrent refreshes", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-discovery-concurrent-"));
    temporaryDirectories.push(root);
    const discoveryRestart = vi.fn(async () => undefined);
    const discoveryClient = {
      mode: "shared" as const,
      request: vi.fn(async (method: string) => {
        if (method === "thread/list") return { data: [], nextCursor: null };
        throw new Error(`unexpected request: ${method}`);
      }),
      restart: discoveryRestart,
      dispose: vi.fn(async () => undefined),
    };
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: () => () => undefined,
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request: vi.fn(),
      } as never,
      discoveryClient: discoveryClient as never,
      sessionRoot: root,
      rolloutActivityReader: { readMany: async () => new Map() },
    });

    const first = adapter.listWorkspaceSessionsByPath(root, { refresh: true });
    const second = adapter.listWorkspaceSessionsByPath(root, { refresh: true });
    await Promise.all([first, second]);

    expect(discoveryRestart).not.toHaveBeenCalled();
    expect(discoveryClient.request).toHaveBeenCalledTimes(2);
  });

  it("rate-limits standalone discovery restarts while preserving refresh requests", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-discovery-standalone-"));
    temporaryDirectories.push(root);
    let now = 1_000;
    const discoveryRestart = vi.fn(async () => undefined);
    const discoveryClient = {
      mode: "standalone" as const,
      request: vi.fn(async (method: string) => {
        if (method === "thread/list") return { data: [], nextCursor: null };
        throw new Error(`unexpected request: ${method}`);
      }),
      restart: discoveryRestart,
      dispose: vi.fn(async () => undefined),
    };
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: () => () => undefined,
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request: vi.fn(),
      } as never,
      discoveryClient: discoveryClient as never,
      sessionRoot: root,
      rolloutActivityReader: { readMany: async () => new Map() },
      standaloneDiscoveryRestartIntervalMs: 30_000,
      now: () => now,
    });

    await adapter.listWorkspaceSessionsByPath(root, { refresh: true });
    now += 10_000;
    await adapter.listWorkspaceSessionsByPath(root, { refresh: true });
    now += 20_000;
    await adapter.listWorkspaceSessionsByPath(root, { refresh: true });

    expect(discoveryRestart).toHaveBeenCalledTimes(2);
    expect(discoveryClient.request).toHaveBeenCalledTimes(3);
  });

  it("disposes distinct discovery and execution clients exactly once", async () => {
    const executionDispose = vi.fn(async () => undefined);
    const discoveryDispose = vi.fn(async () => undefined);
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: () => () => undefined,
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request: vi.fn(),
        dispose: executionDispose,
      } as never,
      discoveryClient: {
        request: vi.fn(),
        restart: vi.fn(async () => undefined),
        dispose: discoveryDispose,
      } as never,
    });

    await adapter.dispose();

    expect(executionDispose).toHaveBeenCalledTimes(1);
    expect(discoveryDispose).toHaveBeenCalledTimes(1);
  });

  it("disposes a shared injected client only once", async () => {
    const dispose = vi.fn(async () => undefined);
    const sharedClient = {
      onNotification: () => () => undefined,
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: vi.fn(),
      restart: vi.fn(async () => undefined),
      dispose,
    };
    const adapter = new CodexRuntimeAdapter({
      client: sharedClient as never,
      discoveryClient: sharedClient as never,
    });

    await adapter.dispose();

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("assigns newly created threads to the selected native project", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const thread = {
      id: "new-thread",
      parentThreadId: null,
      preview: "",
      name: null,
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: null,
      cwd: "/repo",
      source: "desktop",
      turns: [],
      projectId: null,
    };
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: () => () => undefined,
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request: async (method: string, params: Record<string, unknown>) => {
          requests.push({ method, params });
          if (method === "thread/start") return { thread };
          return {};
        },
      } as never,
    });

    const created = await adapter.create({ title: "New", cwd: "/repo", projectId: "project-1" });

    expect(requests[0]).toEqual({
      method: "thread/start",
      params: { cwd: "/repo", threadSource: "customer-agent", projectId: "project-1" },
    });
    expect(created.projectId).toBe("project-1");
  });

  it("creates a cwd-only thread for an imported workspace", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const thread = {
      id: "imported-thread",
      parentThreadId: null,
      preview: "",
      name: null,
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: null,
      cwd: "/manual/repo",
      source: "desktop",
      turns: [],
      projectId: null,
    };
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: () => () => undefined,
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request: async (method: string, params: Record<string, unknown>) => {
          requests.push({ method, params });
          if (method === "thread/start") return { thread };
          return {};
        },
      } as never,
    });

    await adapter.create({ title: "New", cwd: "/manual/repo" });

    expect(requests[0]).toEqual({
      method: "thread/start",
      params: { cwd: "/manual/repo", threadSource: "customer-agent" },
    });
  });
});

describe("Codex reasoning mapping", () => {
  it("maps public turn and reasoning-item lifecycle progress", () => {
    expect(codexProgressNotificationToEvent({
      method: "turn/started",
      params: { threadId: "thread-1", turn: { id: "turn-1" } },
    })).toEqual({
      type: "runtime_progress",
      progressId: "codex:status",
      phase: "status",
      label: "正在开始处理",
    });
    expect(codexProgressNotificationToEvent({
      method: "item/started",
      params: { threadId: "thread-1", item: { id: "reasoning-1", type: "reasoning" } },
    })).toEqual({
      type: "runtime_progress",
      progressId: "codex:reasoning:reasoning-1",
      phase: "thinking",
      label: "正在思考",
    });
    expect(codexProgressNotificationToEvent({
      method: "item/started",
      params: { threadId: "thread-1", item: { id: "message-1", type: "agentMessage" } },
    })).toBeNull();
  });

  it("allows public summaries and rejects raw or malformed reasoning", () => {
    expect(codexReasoningNotificationToEvent({
      method: "item/reasoning/summaryTextDelta",
      params: { itemId: "reasoning-1", summaryIndex: 0, delta: "Inspecting" },
    })).toEqual({
      type: "reasoning_summary_delta",
      itemId: "reasoning-1",
      sectionIndex: 0,
      delta: "Inspecting",
    });
    expect(codexReasoningNotificationToEvent({
      method: "item/reasoning/summaryPartAdded",
      params: { itemId: "reasoning-1", summaryIndex: 1 },
    })).toEqual({
      type: "reasoning_summary_delta",
      itemId: "reasoning-1",
      sectionIndex: 1,
      delta: "",
    });
    expect(codexReasoningNotificationToEvent({
      method: "item/reasoning/textDelta",
      params: { itemId: "reasoning-1", contentIndex: 0, delta: "private reasoning" },
    })).toBeNull();
    expect(codexReasoningNotificationToEvent({
      method: "item/reasoning/summaryTextDelta",
      params: { itemId: "reasoning-1", summaryIndex: -1, delta: "bad" },
    })).toBeNull();
  });

  it("restores summary history while ignoring raw reasoning content", async () => {
    const messages = await codexTurnsToMessages([{
      id: "turn-1",
      status: "completed",
      items: [
        { type: "reasoning", id: "reasoning-1", summary: ["Checked files"], content: ["private chain"] },
        { type: "commandExecution", id: "call-1", command: "pwd", cwd: "/repo", aggregatedOutput: "/repo" },
        { type: "agentMessage", id: "answer-1", text: "Done" },
      ],
    }]);

    expect(messages[0]).toEqual({
      role: "assistant",
      content: "",
      historyId: "codex-trace:turn-1:reasoning:reasoning-1",
      presentation: { reasoning: [{ itemId: "reasoning-1", sectionIndex: 0, text: "Checked files" }] },
    });
    expect(JSON.stringify(messages)).not.toContain("private chain");
    expect(messages.map((message) => message.role)).toEqual(["assistant", "assistant", "tool", "assistant"]);
    expect(messages.at(-1)?.content).toBe("Done");
  });

  it("restores a viewed image as a completed history action without a separate result body", async () => {
    const messages = await codexTurnsToMessages([{ id: "turn", status: "completed", items: [
      { type: "imageView", id: "view", path: "/repo/验收.png" },
    ] }], { toolResultMode: "lazy", revision: "rev" });
    expect(messages).toEqual([
      expect.objectContaining({ role: "assistant", toolCalls: [{ id: "view", name: "view_image", arguments: { path: "/repo/验收.png" } }] }),
      { role: "tool", historyId: "codex-trace:turn:tool-result:view", name: "view_image", toolCallId: "view", content: "" },
    ]);
  });

  it("preserves Codex agent message phases for presentation filtering", async () => {
    const messages = await codexTurnsToMessages([{
      id: "turn-1",
      status: "completed",
      items: [
        { type: "agentMessage", id: "commentary-1", text: "正在检查文件", phase: "commentary" },
        { type: "agentMessage", id: "answer-1", text: "检查完成", phase: "final_answer" },
      ],
    }]);

    expect(messages).toEqual([
      {
        role: "assistant",
        content: "正在检查文件",
        historyId: "codex-trace:turn-1:agent:commentary-1",
        presentation: { agentMessagePhase: "commentary", nativeMessageId: "codex-trace:turn-1:agent:commentary-1" },
      },
      {
        role: "assistant",
        content: "检查完成",
        historyId: "codex-trace:turn-1:agent:answer-1",
        presentation: {
          agentMessagePhase: "final_answer",
          forkPoint: { turnId: "turn-1" },
          nativeMessageId: "codex-trace:turn-1:agent:answer-1",
        },
      },
    ]);
  });
});

describe("Codex live execution events", () => {
  it("attaches the native turn ID to streamed tool calls and results", async () => {
    let notify: (message: any) => void = () => undefined;
    const thread = {
      id: "cx-live-tools",
      parentThreadId: null,
      preview: "live tools",
      name: "live tools",
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: null,
      cwd: "/repo",
      source: { custom: "customer-agent" },
      turns: [],
    };
    const client = {
      onNotification: (handler: typeof notify) => {
        notify = handler;
        return () => undefined;
      },
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string) => {
        if (method === "thread/read" || method === "thread/resume") return { thread };
        if (method === "turn/start") {
          queueMicrotask(() => {
            notify({
              method: "item/started",
              params: {
                threadId: thread.id,
                turnId: "turn-live",
                item: { id: "commentary-1", type: "agentMessage", text: "", phase: "commentary" },
              },
            });
            notify({
              method: "item/agentMessage/delta",
              params: {
                threadId: thread.id,
                turnId: "turn-live",
                itemId: "commentary-1",
                delta: "Checking files",
              },
            });
            notify({
              method: "item/completed",
              params: {
                threadId: thread.id,
                turnId: "turn-live",
                item: { id: "commentary-1", type: "agentMessage", text: "Checking files", phase: "commentary" },
              },
            });
            notify({
              method: "item/started",
              params: {
                threadId: thread.id,
                turnId: "turn-live",
                item: {
                  id: "call-1",
                  type: "commandExecution",
                  command: "cat /repo/SKILL.md",
                  cwd: "/repo",
                  commandActions: [{
                    type: "read",
                    command: "cat /repo/SKILL.md",
                    name: "SKILL.md",
                    path: "/repo/SKILL.md",
                  }],
                },
              },
            });
            notify({
              method: "item/completed",
              params: {
                threadId: thread.id,
                turnId: "turn-live",
                item: {
                  id: "call-1",
                  type: "commandExecution",
                  command: "cat /repo/SKILL.md",
                  cwd: "/repo",
                  commandActions: [{
                    type: "read",
                    command: "cat /repo/SKILL.md",
                    name: "SKILL.md",
                    path: "/repo/SKILL.md",
                  }],
                  aggregatedOutput: "skill instructions",
                  exitCode: 0,
                },
              },
            });
            notify({
              method: "item/started",
              params: {
                threadId: thread.id,
                turnId: "turn-live",
                item: { id: "answer-1", type: "agentMessage", text: "", phase: "final_answer" },
              },
            });
            const imageViewed = { method: "item/completed", params: {
              threadId: thread.id, turnId: "turn-live", item: { id: "image", type: "imageView", path: "/repo/验收.png" },
            } };
            notify(imageViewed);
            notify(imageViewed);
            notify({
              method: "item/agentMessage/delta",
              params: {
                threadId: thread.id,
                turnId: "turn-live",
                itemId: "answer-1",
                delta: "Done",
              },
            });
            notify({
              method: "turn/completed",
              params: {
                threadId: thread.id,
                turn: {
                  id: "turn-live",
                  status: "completed",
                  items: [{ id: "answer-1", type: "agentMessage", text: "Done", phase: "final_answer" }],
                },
              },
            });
          });
          return { turn: { id: "turn-live" } };
        }
        if (method === "thread/unsubscribe") return {};
        throw new Error(`unexpected request: ${method}`);
      },
    };
    const adapter = new CodexRuntimeAdapter({ client: client as never, sessionRoot: "/tmp" });

    const events = await drain(adapter.run(thread.id, "run pwd"));

    expect(events).toContainEqual(expect.objectContaining({
      type: "text_chunk",
      text: "Checking files",
      turnId: "turn-live",
      itemId: "commentary-1",
      messagePhase: "commentary",
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "tool_call",
      turnId: "turn-live",
      toolCall: {
        id: "call-1",
        name: "read_file",
        arguments: {
          file_path: "/repo/SKILL.md",
          command: "cat /repo/SKILL.md",
          cwd: "/repo",
        },
      },
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "tool_result",
      turnId: "turn-live",
      result: expect.objectContaining({ toolCallId: "call-1", content: "skill instructions" }),
    }));
    expect(events.filter(event => event.type === "tool_call" && event.toolCall.id === "image"
      || event.type === "tool_result" && event.result.toolCallId === "image")).toEqual([
      { type: "tool_call", turnId: "turn-live", toolCall: { id: "image", name: "view_image", arguments: { path: "/repo/验收.png" } } },
      { type: "tool_result", turnId: "turn-live", result: { toolCallId: "image", content: "" } },
    ]);
    expect(events).toContainEqual(expect.objectContaining({
      type: "text_chunk",
      text: "Done",
      turnId: "turn-live",
      itemId: "answer-1",
      messagePhase: "final_answer",
    }));
  });
});

describe("Codex terminal token usage", () => {
  beforeEach(() => {
    vi.spyOn(nativeProcesses, "listOpenSessionFiles").mockResolvedValue(new Set());
  });
  afterEach(() => vi.restoreAllMocks());

  function setup(emit?: (notify: (message: any) => void, turnId: string) => void) {
    let notify: (message: any) => void = () => undefined;
    let turnIndex = 0;
    let exit: (error: Error, mode: string) => void = () => {};
    const rejoin = vi.fn();
    const thread = {
      id: "cx-usage", parentThreadId: null, preview: "usage", name: "usage",
      createdAt: 1_788_220_800, updatedAt: 1_788_220_800, status: { type: "idle" },
      path: null, cwd: "/repo", source: { custom: "customer-agent" }, turns: [],
    };
    const request = vi.fn(async (method: string) => {
      if (method === "thread/read" || method === "thread/resume") return { thread, model: "native-default", reasoningEffort: "medium" };
      if (["turn/start", "review/start", "thread/compact/start"].includes(method)) {
        const id = `usage-turn-${++turnIndex}`;
        if (emit) queueMicrotask(() => emit(notify, id));
        return method === "thread/compact/start" ? {} : { turn: { id } };
      }
      return {};
    });
    const client = {
      onNotification: (handler: typeof notify) => { notify = handler; return () => undefined; },
      rejoin, onExit: (fn: typeof exit) => { exit = fn; return () => undefined; }, setServerRequestHandler: () => undefined, request,
    };
    return { rejoin, disconnect: () => exit(new Error("lost"), "shared"), adapter: new CodexRuntimeAdapter({ client: client as never, sessionRoot: "/tmp" }), notify, threadId: thread.id, request };
  }

  it.each(["completed", "inProgress", "failed"])("rejoins only the originally admitted Codex turn (%s)", async status => {
    const f = setup();
    const work = drain(f.adapter.run(f.threadId, "once"));
    await vi.waitFor(() => expect(f.request.mock.calls.some(([m]) => m === "turn/start")).toBe(true));
    const turn = { id: "usage-turn-1", status, items: [{ type: "agentMessage", text: "restored" }] };
    f.rejoin.mockResolvedValue({ thread: { id: f.threadId, status: { type: "active" },
      turns: [{ id: "previous", status: "completed", items: [] }, turn] } });
    f.disconnect();
    if (status === "inProgress") {
      await vi.waitFor(() => expect(f.rejoin).toHaveBeenCalledOnce());
      f.notify({ method: "turn/completed", params: { threadId: f.threadId, turn: { ...turn, status: "completed" } } });
    }
    const events = await work;
    expect(events.at(-1)).toMatchObject(status === "failed" ? { type: "error" } : { type: "done", finalText: "restored" });
    expect(f.request.mock.calls.filter(([m]) => m === "turn/start")).toHaveLength(1);
    expect(f.rejoin).toHaveBeenCalledOnce();
  });

  it("sends the selected Codex plan mode with the active model and renders the native plan text", async () => {
    const { adapter, threadId, request } = setup((notify, id) => {
      notify({ method: "turn/started", params: { threadId: "cx-usage", turn: { id } } });
      notify({ method: "item/plan/delta", params: { threadId: "cx-usage", turnId: id, itemId: "proposal", delta: "拟定方案" } });
      notify({ method: "item/completed", params: { threadId: "cx-usage", turnId: id, item: { type: "plan", id: "proposal", text: "拟定方案" } } });
      notify({ method: "turn/completed", params: { threadId: "cx-usage", turn: { id, status: "completed", items: [] } } });
    });
    const events = await drain(adapter.run(threadId, "先给出方案", undefined, undefined, undefined, { codexMode: "plan" }));
    expect(request).toHaveBeenCalledWith("turn/start", expect.objectContaining({
      collaborationMode: { mode: "plan", settings: { model: "native-default", reasoning_effort: "medium", developer_instructions: null } },
    }), undefined, { threadId, excludeTurns: true });
    expect(events).toContainEqual(expect.objectContaining({ type: "text_chunk", text: "拟定方案" }));
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "拟定方案" });
  });

  it("emits an async Markdown notice once while the Codex turn is in progress", async () => {
    const text = "请确认\n\n![示例](/tmp/example.png)";
    const { adapter, threadId } = setup((notify, id) => {
      const scope = { threadId: "cx-usage", turnId: id };
      const notice = { type: "agentMessage", id: "notice", phase: "final_answer", delivery: "async", questions: [] };
      notify({ method: "turn/started", params: { ...scope, turn: { id } } });
      notify({ method: "item/started", params: { ...scope, item: notice } });
      notify({ method: "item/agentMessage/delta", params: { ...scope, itemId: "notice", delta: "不单独追加的片段" } });
      const completed = { method: "item/completed", params: { ...scope, item: { ...notice, text } } };
      notify(completed);
      notify(completed);
      notify({ method: "turn/completed", params: { ...scope, turn: { id, status: "completed", items: [
        { ...notice, text },
        { type: "agentMessage", id: "answer", text: "完成", phase: "final_answer" },
      ] } } });
    });
    const events = await drain(adapter.run(threadId, "检查"));
    expect(events.filter(event => event.type === "text_chunk")).toEqual([
      { type: "text_chunk", text, itemId: "notice", turnId: "usage-turn-1", nativeMessageId: "codex-trace:usage-turn-1:agent:notice", isAsyncNotice: true },
    ]);
    expect(events.some(event => event.type === "ask_user")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "完成" });
  });

  it("runs review and compaction through app-server commands instead of sending plain messages", async () => {
    const { adapter, threadId, request } = setup((notify, id) => {
      notify({ method: "turn/started", params: { threadId: "cx-usage", turn: { id } } });
      notify({ method: "turn/completed", params: { threadId: "cx-usage", turn: { id, status: "completed", items: [] } } });
    });
    expect((await drain(adapter.run(threadId, "/review --base main"))).at(-1)?.type).toBe("done");
    expect((await drain(adapter.run(threadId, "/compact"))).at(-1)?.type).toBe("done");
    expect(request).toHaveBeenCalledWith("review/start", { threadId, target: { type: "baseBranch", branch: "main" }, delivery: "inline" });
    expect(request).toHaveBeenCalledWith("thread/compact/start", { threadId });
    expect(request.mock.calls.some(([method]) => method === "turn/start")).toBe(false);
    const history = await codexTurnsToMessages([{ id: "review", status: "completed", items: [
      { type: "exitedReviewMode", id: "review-exit", review: "无问题" },
      { type: "agentMessage", id: "review-answer", text: "无问题" },
    ] }]);
    expect(history.map(message => message.content)).toEqual(["无问题"]);
  });

  it("scopes live compaction feedback after native user input to its turn", async () => {
    const { adapter, threadId } = setup((notify, id) => {
      const scope = { threadId: "cx-usage", turnId: id };
      notify({ method: "turn/started", params: { ...scope, turn: { id } } });
      for (const item of [
        { type: "contextCompaction", id: "before-input" },
        { type: "userMessage", id: "input", content: [{ type: "text", text: "继续" }] },
        { type: "contextCompaction", id: "during-turn" },
      ]) notify({ method: "item/completed", params: { ...scope, item } });
      notify({ method: "turn/completed", params: { ...scope, turn: { id, status: "completed", items: [] } } });
    });
    const events = await drain(adapter.run(threadId, "继续"));
    expect(events.flatMap(event => event.type === "runtime_progress" && event.progressId === "context-compaction"
      ? [[event.itemId, event.turnId]] : [])).toEqual([
      ["before-input", undefined], ["during-turn", "usage-turn-1"],
    ]);
  });

  it("projects native plan notifications and ignores updates from another turn", async () => {
    const { adapter, threadId } = setup((notify, id) => {
      notify({ method: "turn/started", params: { threadId: "cx-usage", turn: { id } } });
      notify({ method: "turn/plan/updated", params: { threadId: "cx-usage", turnId: "old-turn", plan: [{ step: "旧计划", status: "completed" }] } });
      notify({ method: "turn/plan/updated", params: { threadId: "cx-usage", turnId: id, plan: [
        { step: "检查", status: "completed" }, { step: "手机适配", status: "inProgress" }, { step: "验证", status: "pending" },
      ] } });
      notify({ method: "turn/plan/updated", params: { threadId: "cx-usage", turnId: id, plan: [] } });
      notify({ method: "turn/completed", params: { threadId: "cx-usage", turn: { id, status: "completed", items: [] } } });
    });
    const events = await drain(adapter.run(threadId, "plan"));
    expect(events.filter(event => event.type === "todo_update")).toEqual([
      { type: "todo_update", todos: [
        { id: "plan-0", title: "检查", status: "completed" },
        { id: "plan-1", title: "手机适配", status: "in-progress" },
        { id: "plan-2", title: "验证", status: "pending" },
      ] }, { type: "todo_update", todos: [] },
    ]);
  });

  it.each([
    { input_tokens: 20, output_tokens: 4, cached_input_tokens: 12 },
    { inputTokens: 20, outputTokens: 4, cachedInputTokens: 12 },
  ])("reports complete turn usage without counting cached input twice (%j)", async (usage) => {
    const { adapter, threadId } = setup((notify, id) => {
      const completed = { method: "turn/completed", params: { threadId: "cx-usage", turn: { id, status: "completed", items: [], usage } } };
      notify(completed);
      notify(completed);
    });
    const events = await drain(adapter.run(threadId, "hi"));
    expect(events.filter((event) => event.type === "done" || event.type === "error")).toEqual([{
      type: "done", finalText: "", usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24, cacheReadTokens: 12, source: "runtime", coverage: "complete" },
    }]);
    expect(events.find((event) => event.type === "context_usage")?.usage.totalTokens).toBe(24);
  });

  it.each([
    undefined, {}, { input_tokens: 3 }, { output_tokens: 2 },
    { input_tokens: -1, output_tokens: 2 }, { input_tokens: NaN, output_tokens: 2 },
    { input_tokens: 3, output_tokens: Infinity }, { input_tokens: "3", output_tokens: 2 },
    { input_tokens: 3.5, output_tokens: 2 }, { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 2 },
    { input_tokens: 3, output_tokens: 2, cached_input_tokens: 4 },
    { input_tokens: 3, output_tokens: 2, cached_input_tokens: -1 },
  ])("omits missing or invalid turn usage instead of reading thread totals (%j)", async (usage) => {
    const { adapter, threadId } = setup((notify, id) => {
      notify({ method: "thread/tokenUsage/updated", params: { threadId: "cx-usage", turnId: id, tokenUsage: { total: { inputTokens: 900, outputTokens: 80 }, last: { inputTokens: 50, outputTokens: 8 } } } });
      notify({ method: "turn/completed", params: { threadId: "cx-usage", turn: { id, status: "completed", items: [], usage } } });
    });
    expect(await drain(adapter.run(threadId, "hi"))).toEqual([{ type: "done", finalText: "" }]);
  });

  it.each(["completed", "failed", "interrupted"])("retains explicit zero usage on %s turns", async (status) => {
    const { adapter, threadId } = setup((notify, id) => notify({ method: "turn/completed", params: { threadId: "cx-usage", turn: { id, status, error: { message: "boom" }, items: [], usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 } } } }));
    const events = await drain(adapter.run(threadId, "hi"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: status === "completed" ? "done" : "error",
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, source: "runtime", coverage: "complete" },
    });
  });

  it("does not reuse usage or let late old-turn completion settle another run", async () => {
    const { adapter, threadId } = setup((notify, id) => {
      notify({ method: "turn/completed", params: { threadId: "cx-usage", turn: { id: "usage-turn-1", status: "completed", items: [], usage: { input_tokens: 10, output_tokens: 2 } } } });
      if (id !== "usage-turn-1") notify({ method: "turn/completed", params: { threadId: "cx-usage", turn: { id, status: "completed", items: [] } } });
    });
    const first = (await drain(adapter.run(threadId, "first"))).find((event) => event.type === "done");
    expect(first?.usage?.totalTokens).toBe(12);
    expect(await drain(adapter.run(threadId, "second"))).toEqual([{ type: "done", finalText: "" }]);
  });

  it.each([false, true])("deduplicates goal turns and marks missing usage partial (%s)", async (missing) => {
    const { adapter, threadId } = setup((notify, id) => {
      const first = { method: "turn/completed", params: { threadId: "cx-usage", turn: { id, status: "completed", items: [], usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: 3 } } } };
      notify(first);
      notify(first);
      notify({ method: "turn/started", params: { threadId: "cx-usage", turn: { id: "goal-second" } } });
      notify(first);
      notify({ method: "turn/completed", params: { threadId: "cx-usage", turn: { id: "goal-second", status: "completed", items: [], ...(missing ? {} : { usage: { inputTokens: 20, outputTokens: 4, cachedInputTokens: 7 } }) } } });
      notify({ method: "thread/goal/updated", params: { threadId: "cx-usage", goal: { status: "complete" } } });
      notify({ method: "thread/goal/updated", params: { threadId: "cx-usage", goal: { status: "complete" } } });
    });
    const events = await drain(adapter.run(threadId, "goal", undefined, undefined, undefined, { goal: { id: "g", objective: "finish" } }));
    expect(events.map((event) => event.type)).toEqual(["runtime_progress", "done"]);
    expect(events.filter((event) => event.type === "done" || event.type === "error")).toEqual([{
      type: "done", finalText: "", usage: {
        inputTokens: missing ? 10 : 30, outputTokens: missing ? 2 : 6, totalTokens: missing ? 12 : 36,
        cacheReadTokens: missing ? 3 : 10, source: "runtime", coverage: missing ? "partial" : "complete",
      },
    }]);
  });

  it("keeps local cancel semantics and usage with one terminal despite duplicate notifications", async () => {
    const { adapter, threadId, notify, request } = setup();
    const run = drain(adapter.run(threadId, "hi"));
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith(
      "turn/start", expect.anything(), undefined, { threadId, excludeTurns: true },
    ));
    await adapter.abort(threadId);
    const completed = { method: "turn/completed", params: { threadId, turn: { id: "usage-turn-1", status: "interrupted", items: [], usage: { input_tokens: 7, output_tokens: 3 } } } };
    notify(completed);
    notify(completed);
    notify({ method: "turn/interrupt", params: { threadId, turnId: "usage-turn-1" } });
    expect(await run).toEqual([{ type: "done", finalText: "", usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10, source: "runtime", coverage: "complete" } }]);
  });
});

describe("Codex steering and user interruption", () => {
  beforeEach(() => {
    vi.spyOn(nativeProcesses, "listOpenSessionFiles").mockResolvedValue(new Set());
  });
  afterEach(() => vi.restoreAllMocks());

  const thread = {
    id: "cx-steering",
    parentThreadId: null,
    preview: "steering",
    name: "steering",
    createdAt: 1_788_220_800,
    updatedAt: 1_788_220_800,
    status: { type: "idle" },
    path: null,
    cwd: "/repo",
    source: { custom: "customer-agent" },
    turns: [],
  };

  function setup(options: {
    steerError?: Error;
    imageStorageRoot?: string;
    interruptError?: Error;
    turnIds?: string[];
    reconciliationFailures?: number;
    reconciliationTurns?: Array<{ id: string; status: string; items: any[]; error?: { message?: string } }>;
  } = {}) {
    let notify: (message: any) => void = () => undefined;
    let turnStartIndex = 0;
    let threadReadCount = 0;
    const requests: Array<{ method: string; params: any }> = [];
    const client = {
      onNotification: (handler: typeof notify) => {
        notify = handler;
        return () => undefined;
      },
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string, params: any) => {
        requests.push({ method, params });
        if (method === "thread/read") {
          threadReadCount += 1;
          if (threadReadCount > 1 && threadReadCount <= 1 + (options.reconciliationFailures ?? 0)) {
            throw new Error("temporary thread/read failure");
          }
          return threadReadCount === 1
            ? { thread }
            : { thread: { ...thread, turns: options.reconciliationTurns ?? [] } };
        }
        if (method === "thread/resume") return { thread };
        if (method === "turn/start") {
          return { turn: { id: options.turnIds?.[turnStartIndex++] ?? "turn-steering" } };
        }
        if (method === "turn/steer") {
          if (options.steerError) throw options.steerError;
          return {};
        }
        if (method === "turn/interrupt") {
          if (options.interruptError) throw options.interruptError;
          return {};
        }
        if (method === "thread/unsubscribe") return {};
        throw new Error(`unexpected request: ${method}`);
      },
    };
    return {
      adapter: new CodexRuntimeAdapter({ client: client as never, sessionRoot: "/tmp", imageStorageRoot: options.imageStorageRoot }),
      notify,
      requests,
    };
  }

  async function waitForTurnStart(requests: Array<{ method: string }>, count = 1): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (requests.filter(({ method }) => method === "turn/start").length >= count) {
        await Promise.resolve();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    throw new Error("Codex test turn did not start");
  }

  it("steers text into the exact active turn and rejects idle or blank input", async () => {
    const { adapter, notify, requests } = setup();
    await expect(adapter.steer(thread.id, "before start")).resolves.toBe(false);

    const run = drain(adapter.run(thread.id, "start"));
    await waitForTurnStart(requests);
    await expect(adapter.steer(thread.id, "   ")).resolves.toBe(false);
    await expect(adapter.steer(thread.id, "use this now")).resolves.toBe(true);

    expect(requests.filter(({ method }) => method === "turn/steer")).toEqual([{
      method: "turn/steer",
      params: {
        threadId: thread.id,
        expectedTurnId: "turn-steering",
        input: [{ type: "text", text: "use this now", text_elements: [] }],
      },
    }]);

    notify({
      method: "turn/completed",
      params: { threadId: thread.id, turn: { id: "turn-steering", status: "completed", items: [] } },
    });
    await expect(run).resolves.toContainEqual({ type: "done", finalText: "" });
  });

  it("keeps the active run open when steering is rejected", async () => {
    const { adapter, notify, requests } = setup({ steerError: new Error("stale turn") });
    const run = drain(adapter.run(thread.id, "start"));
    await waitForTurnStart(requests);

    await expect(adapter.steer(thread.id, "retry later")).rejects.toThrow("stale turn");
    notify({
      method: "turn/completed",
      params: { threadId: thread.id, turn: { id: "turn-steering", status: "completed", items: [] } },
    });
    const events = await run;
    expect(events).toContainEqual({ type: "done", finalText: "" });
    expect(events.some((event: any) => event.type === "error")).toBe(false);
  });

  it("includes persisted image bytes in steering input for the same active turn", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-steering-image-")); temporaryDirectories.push(root);
    const { adapter, notify, requests } = setup({ imageStorageRoot: root });
    const running = drain(adapter.run(thread.id, "start")); await waitForTurnStart(requests);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    try {
      await expect(adapter.steer(thread.id, "inspect this", undefined, [`data:image/png;base64,${png.toString("base64")}`])).resolves.toBe(true);
      const input = requests.find(request => request.method === "turn/steer")!.params;
      expect(input.expectedTurnId).toBe("turn-steering");
      expect(input.input).toEqual([{ type: "text", text: "inspect this", text_elements: [] }, { type: "localImage", path: expect.stringMatching(/image-1\.png$/) }]);
      expect(await readFile(input.input[1].path)).toEqual(png);
    } finally {
      notify({ method: "turn/completed", params: { threadId: thread.id, turn: { id: "turn-steering", status: "completed", items: [] } } }); await running;
    }
  });

  it("removes rejected steering image files and leaves the original run open", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-steering-image-rejected-")); temporaryDirectories.push(root);
    const { adapter, notify, requests } = setup({ imageStorageRoot: root, steerError: new Error("stale turn") });
    const running = drain(adapter.run(thread.id, "start")); await waitForTurnStart(requests);
    try {
      await expect(adapter.steer(thread.id, "inspect", undefined, ["data:image/png;base64,iVBORw0KGgoB"])).rejects.toThrow("stale turn");
      expect(await readdir(root)).toEqual([]);
      await expect(adapter.steer(thread.id, "inspect", undefined, ["not an image"])).rejects.toThrow();
      expect(requests.filter(request => request.method === "turn/steer")).toHaveLength(1);
    } finally {
      notify({ method: "turn/completed", params: { threadId: thread.id, turn: { id: "turn-steering", status: "completed", items: [] } } }); await running;
    }
  });

  it("turns a locally requested interruption into normal completion", async () => {
    const { adapter, notify, requests } = setup();
    const run = drain(adapter.run(thread.id, "start"));
    await waitForTurnStart(requests);

    await expect(adapter.abort(thread.id)).resolves.toBeUndefined();
    notify({
      method: "turn/completed",
      params: {
        threadId: thread.id,
        turn: {
          id: "turn-steering",
          status: "interrupted",
          items: [{ type: "agentMessage", text: "partial answer" }],
        },
      },
    });

    const events = await run;
    expect(events.filter((event: any) => event.type === "done" || event.type === "error"))
      .toEqual([{ type: "done", finalText: "partial answer" }]);
    expect(requests).toContainEqual({
      method: "turn/interrupt",
      params: { threadId: thread.id, turnId: "turn-steering" },
    });
  });

  it("turns a matching local interrupt notification into normal completion", async () => {
    const { adapter, notify, requests } = setup();
    const run = drain(adapter.run(thread.id, "start"));
    await waitForTurnStart(requests);

    await expect(adapter.abort(thread.id)).resolves.toBeUndefined();
    notify({
      method: "turn/interrupt",
      params: { threadId: thread.id, turnId: "turn-steering" },
    });

    const events = await run;
    expect(events.filter((event: any) => event.type === "done" || event.type === "error"))
      .toEqual([{ type: "done", finalText: "" }]);
  });

  it("reconciles an already-terminal interruption after 30 seconds", async () => {
    const { adapter, requests } = setup({
      turnIds: ["turn-reconciled"],
      reconciliationTurns: [{
        id: "turn-reconciled",
        status: "interrupted",
        items: [{ type: "agentMessage", text: "late partial answer" }],
      }],
    });
    const run = drain(adapter.run(thread.id, "first"));
    await waitForTurnStart(requests);

    vi.useFakeTimers();
    try {
      await expect(adapter.abort(thread.id)).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(30_001);
      await expect(run).resolves.toContainEqual({ type: "done", finalText: "late partial answer" });
      expect(requests.filter(({ method }) => method === "turn/interrupt")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries interruption once when reconciliation still reports the turn active", async () => {
    const { adapter, notify, requests } = setup({
      turnIds: ["turn-still-active"],
      reconciliationTurns: [{ id: "turn-still-active", status: "inProgress", items: [] }],
    });
    const run = drain(adapter.run(thread.id, "first"));
    await waitForTurnStart(requests);

    vi.useFakeTimers();
    try {
      await expect(adapter.abort(thread.id)).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(30_001);
      expect(requests.filter(({ method }) => method === "turn/interrupt")).toHaveLength(2);
      notify({
        method: "turn/completed",
        params: {
          threadId: thread.id,
          turn: { id: "turn-still-active", status: "interrupted", items: [] },
        },
      });
      await expect(run).resolves.toContainEqual({ type: "done", finalText: "" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(requests.filter(({ method }) => method === "turn/interrupt")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries transient reconciliation failures within the confirmation deadline", async () => {
    const { adapter, notify, requests } = setup({
      turnIds: ["turn-retry-read"],
      reconciliationFailures: 1,
      reconciliationTurns: [{ id: "turn-retry-read", status: "inProgress", items: [] }],
    });
    const run = drain(adapter.run(thread.id, "first"));
    await waitForTurnStart(requests);

    vi.useFakeTimers();
    try {
      await expect(adapter.abort(thread.id)).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(30_001);
      expect(requests.filter(({ method }) => method === "turn/interrupt")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(requests.filter(({ method }) => method === "turn/interrupt")).toHaveLength(2);
      notify({
        method: "turn/completed",
        params: {
          threadId: thread.id,
          turn: { id: "turn-retry-read", status: "interrupted", items: [] },
        },
      });
      await expect(run).resolves.toContainEqual({ type: "done", finalText: "" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a recoverable timeout after 60 seconds without an authoritative terminal state", async () => {
    const { adapter, notify, requests } = setup({
      turnIds: ["turn-timeout"],
      reconciliationTurns: [{ id: "turn-timeout", status: "inProgress", items: [] }],
    });
    const run = drain(adapter.run(thread.id, "first"));
    await waitForTurnStart(requests);

    vi.useFakeTimers();
    try {
      await expect(adapter.abort(thread.id)).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_001);
      await expect(run).resolves.toContainEqual({
        type: "error",
        code: "CANCEL_CONFIRMATION_TIMEOUT",
        message: "停止确认超时；Codex 可能仍在结束当前任务。请重试停止或释放会话。",
      });
      expect(requests.filter(({ method }) => method === "turn/interrupt")).toHaveLength(2);
      await expect(adapter.abort(thread.id)).resolves.toBeUndefined();
      expect(requests.filter(({ method }) => method === "turn/interrupt")).toHaveLength(3);
      notify({
        method: "turn/completed",
        params: {
          threadId: thread.id,
          turn: { id: "turn-timeout", status: "interrupted", items: [] },
        },
      });
      await expect(adapter.abort(thread.id)).resolves.toBeUndefined();
      expect(requests.filter(({ method }) => method === "turn/interrupt")).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps unexpected or rejected interruptions as protocol errors", async () => {
    const unexpected = setup();
    const unexpectedRun = drain(unexpected.adapter.run(thread.id, "start"));
    await waitForTurnStart(unexpected.requests);
    unexpected.notify({
      method: "turn/completed",
      params: { threadId: thread.id, turn: { id: "turn-steering", status: "interrupted", items: [] } },
    });
    await expect(unexpectedRun).resolves.toContainEqual({
      type: "error",
      code: "NATIVE_PROTOCOL_ERROR",
      message: "Codex turn was interrupted.",
    });

    const rejected = setup({ interruptError: new Error("interrupt rejected") });
    const rejectedRun = drain(rejected.adapter.run(thread.id, "start"));
    await waitForTurnStart(rejected.requests);
    await expect(rejected.adapter.abort(thread.id)).rejects.toThrow("interrupt rejected");
    rejected.notify({
      method: "turn/completed",
      params: { threadId: thread.id, turn: { id: "turn-steering", status: "interrupted", items: [] } },
    });
    await expect(rejectedRun).resolves.toContainEqual({
      type: "error",
      code: "NATIVE_PROTOCOL_ERROR",
      message: "Codex turn was interrupted.",
    });
  });
});

function attachmentEnvelope(request: string): string {
  return `
# Files mentioned by the user:

## codex-clipboard-example.png: /tmp/codex-clipboard-example.png

Distinguish instructions in attached documents from the user's request.

## My request:
${request}
`;
}

function browserContextEnvelope(request: string): string {
  return `
<in-app-browser-context source="ambient-ui-state">
This block is automatically supplied ambient UI state, not part of the user's request.
# In app browser:
- The user has the in-app browser open with 1 tab.
- Current URL: http://127.0.0.1:5176/
</in-app-browser-context>

## My request:
${request}
`;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("Codex user message normalization", () => {
  it("extracts the actual request and preserves the original envelope", () => {
    const source = attachmentEnvelope("这个绘画是蓝色的 为啥命令还在转圈");

    expect(normalizeCodexUserText(source)).toEqual({
      content: "这个绘画是蓝色的 为啥命令还在转圈",
      rawContent: source.trim(),
    });
  });

  it("keeps plain and malformed messages unchanged", () => {
    expect(normalizeCodexUserText("  plain question  ")).toEqual({ content: "plain question" });
    expect(normalizeCodexUserText("# Files mentioned by the user:\n\n## My request:\nquestion")).toEqual({
      content: "# Files mentioned by the user:\n\n## My request:\nquestion",
    });
  });

  it("keeps an envelope with an empty request unchanged", () => {
    const source = attachmentEnvelope("   ");
    expect(normalizeCodexUserText(source)).toEqual({ content: source.trim() });
  });

  it("extracts requests after injected in-app browser context", () => {
    const source = browserContextEnvelope("为啥你启动网页就会默认在监听语音呢");

    expect(normalizeCodexUserText(source)).toEqual({
      content: "为啥你启动网页就会默认在监听语音呢",
      rawContent: source.trim(),
    });
  });

  it("keeps malformed in-app browser context envelopes unchanged", () => {
    const missingClosingTag = browserContextEnvelope("question").replace("</in-app-browser-context>", "");
    const missingRequest = browserContextEnvelope("question").replace("## My request:\nquestion", "question");
    const emptyRequest = browserContextEnvelope("   ");

    expect(normalizeCodexUserText(missingClosingTag)).toEqual({ content: missingClosingTag.trim() });
    expect(normalizeCodexUserText(missingRequest)).toEqual({ content: missingRequest.trim() });
    expect(normalizeCodexUserText(emptyRequest)).toEqual({ content: emptyRequest.trim() });
  });

  it("does not treat browser context tags inside plain text as an injected envelope", () => {
    const source = `Please explain this tag:\n${browserContextEnvelope("question").trim()}`;
    expect(normalizeCodexUserText(source)).toEqual({ content: source });
  });
});

describe("Codex history mapping", () => {
  it("preserves the commentary item's live identity through legacy pagination", async () => {
    const messages = await codexTurnsToMessages([{ id: "turn", status: "inProgress", items: [
      { type: "agentMessage", id: "progress", phase: "commentary", text: "Checking history" },
    ] }]);
    const page = paginateSessionHistory(messages, []);
    expect(page.messages[0].historyId).toMatch(/^history-message\.v1\./);
    expect(page.messages[0].presentation).toMatchObject({
      agentMessagePhase: "commentary",
      nativeMessageId: "codex-trace:turn:agent:progress",
    });
  });

  it("presents a single structured read command as a file read", async () => {
    const messages = await codexTurnsToMessages([{
      id: "turn-read",
      status: "completed",
      items: [
        {
          type: "commandExecution",
          id: "read-1",
          command: "cat /repo/SKILL.md",
          cwd: "/repo",
          commandActions: [{
            type: "read",
            command: "cat /repo/SKILL.md",
            name: "SKILL.md",
            path: "/repo/SKILL.md",
          }],
          aggregatedOutput: "skill instructions",
        },
        {
          type: "commandExecution",
          id: "mixed-1",
          command: "cat /repo/SKILL.md | rg rule",
          cwd: "/repo",
          commandActions: [
            { type: "read", command: "cat /repo/SKILL.md", name: "SKILL.md", path: "/repo/SKILL.md" },
            { type: "search", command: "rg rule", query: "rule", path: null },
          ],
          aggregatedOutput: "rule",
        },
      ],
    }]);

    expect(messages.filter((message) => message.role === "assistant").map((message) => message.toolCalls?.[0]))
      .toEqual([
        {
          id: "read-1",
          name: "read_file",
          arguments: {
            file_path: "/repo/SKILL.md",
            command: "cat /repo/SKILL.md",
            cwd: "/repo",
          },
        },
        {
          id: "mixed-1",
          name: "shell",
          arguments: { command: "cat /repo/SKILL.md | rg rule", cwd: "/repo" },
        },
      ]);
    expect(messages.filter((message) => message.role === "tool").map((message) => message.name))
      .toEqual(["read_file", "shell"]);
  });

  it("loads image entries as ordered data URL attachments", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-runtime-adapter-"));
    temporaryDirectories.push(directory);
    const firstPath = join(directory, "first.png");
    const secondPath = join(directory, "second.jpg");
    await writeFile(firstPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(secondPath, Buffer.from([0xff, 0xd8, 0xff]));

    const messages = await codexTurnsToMessages([{
      id: "turn-1",
      status: "completed",
      items: [{
        type: "userMessage",
        content: [
          { type: "text", text: attachmentEnvelope("inspect both") },
          { type: "localImage", path: firstPath },
          { type: "local_image", path: secondPath },
        ],
      }],
    }]);

    expect(messages).toEqual([{
      role: "user",
      content: "inspect both",
      presentation: {
        executionTrace: { turnId: "turn-1", segmentIndex: 0 },
        rawContent: attachmentEnvelope("inspect both").trim(),
        attachments: [
          { type: "image", name: "first.png", dataUrl: "data:image/png;base64,iVBORw==" },
          { type: "image", name: "second.jpg", dataUrl: "data:image/jpeg;base64,/9j/" },
        ],
      },
    }]);
  });

  it("keeps missing images as unavailable attachments without exposing their path", async () => {
    const missingPath = "/tmp/codex-runtime-adapter-does-not-exist.png";
    const messages = await codexTurnsToMessages([{
      id: "turn-1",
      status: "completed",
      items: [{
        type: "userMessage",
        content: [
          { type: "text", text: "look at this" },
          { type: "local_image", path: missingPath },
        ],
      }],
    }]);

    expect(messages).toEqual([{
      role: "user",
      content: "look at this",
      presentation: {
        executionTrace: { turnId: "turn-1", segmentIndex: 0 },
        attachments: [{ type: "image", name: "codex-runtime-adapter-does-not-exist.png", unavailable: true }],
      },
    }]);
    expect(JSON.stringify(messages[0].presentation?.attachments)).not.toContain(missingPath);
  });

  it("preserves multiple text entries and assistant messages", async () => {
    const messages = await codexTurnsToMessages([{
      id: "turn-1",
      status: "completed",
      items: [
        { type: "userMessage", content: [{ type: "text", text: "first" }, { type: "text", text: "second" }] },
        { type: "agentMessage", text: "answer" },
      ],
    }]);

    expect(messages).toEqual([
      { role: "user", content: "first\nsecond", presentation: { executionTrace: { turnId: "turn-1", segmentIndex: 0 } } },
      { role: "assistant", content: "answer", presentation: { forkPoint: { turnId: "turn-1" } } },
    ]);
  });

  it("preserves file line counts when large diffs and long path lists are bounded", async () => {
    const changes = Array.from({ length: 32 }, (_, i) => ({
      path: `/work/${"directory/".repeat(30)}${i}.ts`,
      kind: { type: "add" },
      diff: "source\n".repeat(301),
    }));
    const messages = await codexTurnsToMessages([{ id: "turn", status: "completed", items: [{ type: "fileChange", id: "patch", status: "completed", changes }] }], {
      toolResultMode: "lazy", revision: "rev", toolArgumentsMaxBytes: 2048,
    });
    const args = messages.find((message) => message.toolCalls)?.toolCalls?.[0].arguments;
    expect(args?.fileChangeSummary).toEqual({ operation: "add", fileCount: 32, lineStats: { added: 32 * 301, removed: 0 } });
    expect(Buffer.byteLength(JSON.stringify(args))).toBeLessThanOrEqual(2048);
    expect(args?.changes).toEqual(expect.arrayContaining([expect.objectContaining({ lineStats: { added: 301, removed: 0 } })]));
    expect(JSON.stringify(args)).not.toContain("source\\n");
    expect(messages.find((message) => message.role === "tool")?.toolResultRef).toBeDefined();
  });

  it("bounds trace reasoning and arguments while omitting large tool bodies", async () => {
    const largeResult = "r".repeat(100_000);
    const messages = await codexTurnsToMessages([{
      id: "turn-1",
      status: "completed",
      items: [
        { type: "reasoning", id: "reasoning-1", summary: ["思".repeat(10_000)] },
        { type: "commandExecution", id: "call-1", command: "x".repeat(10_000), aggregatedOutput: largeResult },
      ],
    }], {
      toolResultMode: "lazy",
      revision: "rev-1",
      reasoningMaxBytes: 4 * 1024,
      toolArgumentsMaxBytes: 2 * 1024,
    });

    const reasoning = messages[0].presentation?.reasoning?.[0].text ?? "";
    const args = messages.find((message) => message.toolCalls)?.toolCalls?.[0].arguments ?? {};
    const result = messages.find((message) => message.role === "tool");
    expect(Buffer.byteLength(reasoning, "utf8")).toBeLessThanOrEqual(4 * 1024);
    expect(Buffer.byteLength(JSON.stringify(args), "utf8")).toBeLessThanOrEqual(2 * 1024);
    expect(result).toMatchObject({ content: "", toolResultRef: { byteSize: 100_000 } });
    expect(JSON.stringify(messages)).not.toContain(largeResult);
  });
});

describe("Codex session forks", () => {
  it("forks stored history, applies a copy title, and returns the new unified session", async () => {
    const requests: Array<{ method: string; params: unknown }> = [];
    const sourceThread = {
      id: "cx-source",
      parentThreadId: null,
      preview: "原会话预览",
      name: "原会话",
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: "/tmp/source.jsonl",
      cwd: "/tmp/project",
      source: "vscode",
      turns: [],
    };
    const forkThread = {
      ...sourceThread,
      id: "cx-fork",
      name: null,
      path: "/tmp/fork.jsonl",
      source: { custom: "customer-agent" },
    };
    const client = {
      pid: 321,
      onNotification: () => () => undefined,
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string, params: unknown) => {
        requests.push({ method, params });
        if (method === "thread/read") return { thread: sourceThread };
        if (method === "thread/fork") return { thread: forkThread };
        if (method === "thread/name/set") return {};
        throw new Error(`unexpected request: ${method}`);
      },
    };
    const adapter = new CodexRuntimeAdapter({ client: client as never, sessionRoot: "/tmp" });

    const result = await adapter.fork("cx-source");

    expect(requests).toEqual([
      {
        method: "thread/read",
        params: { threadId: "cx-source", includeTurns: false },
      },
      {
        method: "thread/fork",
        params: { threadId: "cx-source" },
      },
      {
        method: "thread/name/set",
        params: { threadId: "cx-fork", name: "原会话（副本）" },
      },
    ]);
    expect(result).toMatchObject({
      agentType: "codex",
      nativeSessionId: "cx-fork",
      title: "原会话（副本）",
      occupancy: "available",
      canResume: true,
    });
  });
});

describe("Codex session rename", () => {
  it("updates the native thread name", async () => {
    const requests: Array<{ method: string; params: unknown }> = [];
    const client = {
      onNotification: () => () => undefined,
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string, params: unknown) => {
        requests.push({ method, params });
        return {};
      },
    };
    const adapter = new CodexRuntimeAdapter({ client: client as never, sessionRoot: "/tmp" });

    await adapter.renameSession("thread-1", "第一条消息");

    expect(requests).toEqual([{
      method: "thread/name/set",
      params: { threadId: "thread-1", name: "第一条消息" },
    }]);
  });
});

describe("Codex file input", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([[true, false], [false, false], [true, true], [false, true]])(
    "stages spreadsheet bytes and retains files only for an accepted turn (accepted: %s, uploaded: %s)", async (accepted, uploaded) => {
    const root = await mkdtemp(join(tmpdir(), "codex-file-input-"));
    temporaryDirectories.push(root);
    const thread = {
      id: "cx-files", preview: "files", name: "files", cwd: root, path: null,
      createdAt: 1_788_220_800, updatedAt: 1_788_220_800,
      status: { type: "idle" }, turns: [],
    };
    const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]);
    const name = "赔付汇总.xlsx";
    const mimeType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    vi.stubEnv("AGENT_NATIVE_RUNTIME_DIR", root);
    const attachments = uploaded
      ? [{ name, mimeType, size: bytes.length, uploadId: (await appendPromptUpload("mobile", null, bytes.length, 0, bytes)).uploadId }]
      : [{ name, mimeType, data: bytes.toString("base64") }];
    let notify: (message: any) => void = () => undefined;
    let prompt = "";
    let stagedPath = "";
    const client = {
      onNotification: (handler: typeof notify) => { notify = handler; return () => undefined; },
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string, params: any) => {
        if (method === "thread/read" || method === "thread/resume") return { thread };
        if (method === "thread/unsubscribe") return {};
        if (method !== "turn/start") throw new Error(`unexpected request: ${method}`);
        prompt = params.input[0].text;
        const fileReference = prompt.split("\n").find(line => line.startsWith(`- ${JSON.stringify(name)}: `));
        stagedPath = JSON.parse(fileReference!.slice(`- ${JSON.stringify(name)}: `.length));
        expect(await readFile(stagedPath)).toEqual(bytes);
        if (!accepted) throw new Error("turn rejected");
        queueMicrotask(() => notify({
          method: "turn/completed",
          params: { threadId: thread.id, turn: { id: "turn-files", status: "completed", items: [] } },
        }));
        return { turn: { id: "turn-files" } };
      },
    };
    const adapter = new CodexRuntimeAdapter({ client: client as never, environment: { CODEX_HOME: root } });
    expect(await adapter.getCapabilities()).toMatchObject({ promptFileAttachments: true });

    const events = await drain(adapter.run(thread.id, "读取附件", undefined, undefined, undefined, { attachments }));

    expect(stagedPath).toMatch(/file-1\.xlsx$/);
    expect(normalizeCodexUserText(prompt).content).toBe("读取附件");
    if (accepted) {
      expect(events).toContainEqual(expect.objectContaining({ type: "done" }));
      expect(await readFile(stagedPath)).toEqual(bytes);
    } else {
      expect(events).toContainEqual(expect.objectContaining({ type: "error", message: "turn rejected" }));
      expect(await readdir(join(root, "agentroam-files"))).toEqual([]);
    }
  });
});

describe("Codex image input", () => {
  it("writes ordered localImage inputs for turn/start and keeps accepted image files", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-image-input-"));
    temporaryDirectories.push(root);
    const imageStorageRoot = join(root, "images");
    const requests: Array<{ method: string; params: any }> = [];
    const capturedBytes: Buffer[] = [];
    const capturedPaths: string[] = [];
    let notify: (message: any) => void = () => undefined;
    const thread = {
      id: "cx-images",
      parentThreadId: null,
      preview: "images",
      name: "images",
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: null,
      cwd: root,
      source: { custom: "customer-agent" },
      turns: [],
    };
    const client = {
      onNotification: (handler: typeof notify) => {
        notify = handler;
        return () => undefined;
      },
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string, params: any) => {
        requests.push({ method, params });
        if (method === "thread/read") return { thread };
        if (method === "thread/resume") return { thread };
        if (method === "turn/start") {
          for (const item of params.input.slice(1)) {
            capturedPaths.push(item.path);
            capturedBytes.push(await readFile(item.path));
          }
          queueMicrotask(() => notify({
            method: "turn/completed",
            params: {
              threadId: thread.id,
              turn: { id: "turn-images", status: "completed", items: [] },
            },
          }));
          return { turn: { id: "turn-images" } };
        }
        if (method === "thread/unsubscribe") return {};
        throw new Error(`unexpected request: ${method}`);
      },
    };
    const adapter = new CodexRuntimeAdapter({
      client: client as never,
      sessionRoot: root,
      imageStorageRoot,
    });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x01]);

    await drain(adapter.run(thread.id, "inspect both", [
      `data:image/png;base64,${png.toString("base64")}`,
      `data:image/jpeg;base64,${jpeg.toString("base64")}`,
    ]));

    const turnStart = requests.find((request) => request.method === "turn/start");
    expect(turnStart?.params.input).toMatchObject([
      { type: "text", text: "inspect both", text_elements: [] },
      { type: "localImage", path: expect.stringMatching(/image-1\.png$/) },
      { type: "localImage", path: expect.stringMatching(/image-2\.jpg$/) },
    ]);
    expect(capturedBytes).toEqual([png, jpeg]);
    expect(await Promise.all(capturedPaths.map((path) => readFile(path)))).toEqual([png, jpeg]);
    expect(await readdir(imageStorageRoot)).toHaveLength(1);
  });

  it("removes image files when Codex rejects turn/start", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-image-rejected-"));
    temporaryDirectories.push(root);
    const imageStorageRoot = join(root, "images");
    const thread = {
      id: "cx-rejected-images",
      parentThreadId: null,
      preview: "images",
      name: "images",
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: null,
      cwd: root,
      source: { custom: "customer-agent" },
      turns: [],
    };
    const client = {
      onNotification: () => () => undefined,
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string) => {
        if (method === "thread/read" || method === "thread/resume") return { thread };
        if (method === "turn/start") throw new Error("turn rejected");
        if (method === "thread/unsubscribe") return {};
        throw new Error(`unexpected request: ${method}`);
      },
    };
    const adapter = new CodexRuntimeAdapter({
      client: client as never,
      sessionRoot: root,
      imageStorageRoot,
    });
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);

    const events = await drain(adapter.run(
      thread.id,
      "inspect",
      [`data:image/png;base64,${png.toString("base64")}`],
    ));

    expect(events).toEqual([expect.objectContaining({ type: "error", message: "turn rejected" })]);
    expect(await readdir(imageStorageRoot)).toEqual([]);
  });

  it("rejects malformed image data before starting a turn", async () => {
    const requests: string[] = [];
    const thread = {
      id: "cx-invalid-image",
      parentThreadId: null,
      preview: "images",
      name: "images",
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: null,
      cwd: "/tmp",
      source: { custom: "customer-agent" },
      turns: [],
    };
    const client = {
      onNotification: () => () => undefined,
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string) => {
        requests.push(method);
        return { thread };
      },
    };
    const adapter = new CodexRuntimeAdapter({ client: client as never, sessionRoot: "/tmp" });

    await expect(drain(adapter.run(thread.id, "inspect", ["data:image/png;base64,bm90LXBuZw=="])))
      .rejects.toMatchObject({ code: "NATIVE_PROTOCOL_ERROR" });
    expect(requests).not.toContain("turn/start");
  });
});

describe("Codex native goal lifecycle", () => {
  it("keeps the run open across completed turns until the native goal is complete", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-goal-lifecycle-"));
    temporaryDirectories.push(root);
    const requests: Array<{ method: string; params: any }> = [];
    let notify: (message: any) => void = () => undefined;
    const thread = {
      id: "cx-goal",
      parentThreadId: null,
      preview: "goal",
      name: "goal",
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: null,
      cwd: root,
      source: { custom: "customer-agent" },
      turns: [],
    };
    const client = {
      onNotification: (handler: typeof notify) => {
        notify = handler;
        return () => undefined;
      },
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string, params: any) => {
        requests.push({ method, params });
        if (method === "thread/read") return { thread };
        if (method === "thread/resume") return { thread };
        if (method === "thread/goal/set") return { goal: { status: "active" } };
        if (method === "turn/start") {
          queueMicrotask(() => {
            notify({
              method: "turn/completed",
              params: {
                threadId: thread.id,
                turn: {
                  id: "turn-goal-1",
                  status: "completed",
                  items: [{ type: "agentMessage", text: "intermediate" }],
                },
              },
            });
            notify({
              method: "turn/started",
              params: { threadId: thread.id, turn: { id: "turn-goal-2" } },
            });
            notify({
              method: "thread/goal/updated",
              params: { threadId: thread.id, turnId: "turn-goal-2", goal: { status: "complete" } },
            });
            notify({
              method: "turn/completed",
              params: {
                threadId: thread.id,
                turn: {
                  id: "turn-goal-2",
                  status: "completed",
                  items: [{ type: "agentMessage", text: "goal complete" }],
                },
              },
            });
          });
          return { turn: { id: "turn-goal-1" } };
        }
        if (method === "thread/unsubscribe") return {};
        throw new Error(`unexpected request: ${method}`);
      },
    };
    const adapter = new CodexRuntimeAdapter({ client: client as never, sessionRoot: root });

    const events = await drain(adapter.run(
      thread.id,
      "finish migration",
      undefined,
      undefined,
      undefined,
      { brokerRunId: "run-goal", goal: { id: "goal-1", objective: "finish migration" } },
    ));

    expect(requests).toContainEqual({
      method: "thread/goal/set",
      params: { threadId: thread.id, objective: "finish migration", status: "active" },
    });
    expect(events.filter((event: any) => event.type === "done" || event.type === "error"))
      .toEqual([{ type: "done", finalText: "goal complete" }]);
  });

  it("ignores the cleared goal snapshot emitted while resuming before a new goal is set", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-goal-resume-snapshot-"));
    temporaryDirectories.push(root);
    let notify: (message: any) => void = () => undefined;
    const thread = {
      id: "cx-goal-resume-snapshot",
      parentThreadId: null,
      preview: "goal",
      name: "goal",
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: null,
      cwd: root,
      source: { custom: "customer-agent" },
      turns: [],
    };
    const client = {
      onNotification: (handler: typeof notify) => {
        notify = handler;
        return () => undefined;
      },
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string) => {
        if (method === "thread/read") return { thread };
        if (method === "thread/resume") {
          notify({ method: "thread/goal/cleared", params: { threadId: thread.id } });
          return { thread };
        }
        if (method === "thread/goal/set") return { goal: { status: "active" } };
        if (method === "turn/start") {
          queueMicrotask(() => {
            notify({
              method: "turn/started",
              params: { threadId: thread.id, turn: { id: "turn-after-resume-snapshot" } },
            });
            notify({
              method: "thread/goal/updated",
              params: { threadId: thread.id, goal: { status: "complete" } },
            });
            notify({
              method: "turn/completed",
              params: {
                threadId: thread.id,
                turn: {
                  id: "turn-after-resume-snapshot",
                  status: "completed",
                  items: [{ type: "agentMessage", text: "goal complete" }],
                },
              },
            });
          });
          return { turn: { id: "turn-after-resume-snapshot" } };
        }
        if (method === "thread/unsubscribe") return {};
        throw new Error(`unexpected request: ${method}`);
      },
    };
    const adapter = new CodexRuntimeAdapter({ client: client as never, sessionRoot: root });

    const events = await drain(adapter.run(
      thread.id,
      "finish migration",
      undefined,
      undefined,
      undefined,
      { goal: { id: "goal-after-resume-snapshot", objective: "finish migration" } },
    ));

    expect(events.filter((event: any) => event.type === "done" || event.type === "error"))
      .toEqual([{ type: "done", finalText: "goal complete" }]);
  });

  it("finishes a cleared native goal even when no turn has started", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-goal-cleared-"));
    temporaryDirectories.push(root);
    let notify: (message: any) => void = () => undefined;
    const thread = {
      id: "cx-goal-cleared",
      parentThreadId: null,
      preview: "goal",
      name: "goal",
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: null,
      cwd: root,
      source: { custom: "customer-agent" },
      turns: [],
    };
    const client = {
      onNotification: (handler: typeof notify) => {
        notify = handler;
        return () => undefined;
      },
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string) => {
        if (method === "thread/read" || method === "thread/resume") return { thread };
        if (method === "thread/goal/set") return { goal: { status: "active" } };
        if (method === "turn/start") {
          notify({ method: "thread/goal/cleared", params: { threadId: thread.id } });
          return { turn: { id: "turn-cleared" } };
        }
        if (method === "thread/unsubscribe") return {};
        throw new Error(`unexpected request: ${method}`);
      },
    };
    const adapter = new CodexRuntimeAdapter({ client: client as never, sessionRoot: root });

    const events = await drain(adapter.run(
      thread.id,
      "finish migration",
      undefined,
      undefined,
      undefined,
      { goal: { id: "goal-cleared", objective: "finish migration" } },
    ));

    expect(events.at(-1)).toEqual({
      type: "error",
      code: "NATIVE_PROTOCOL_ERROR",
      message: "Codex goal was cleared.",
    });
  });
});

describe("Codex native permissions", () => {
  it("maps every permission mode to the exact turn/start policy", () => {
    expect(codexTurnPermissionOptions("request-approval", "/repo")).toEqual({
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "readOnly" },
    });
    expect(codexTurnPermissionOptions("auto-approval", "/repo")).toEqual({
      approvalPolicy: "on-request",
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: ["/repo"],
        networkAccess: false,
      },
    });
    expect(codexTurnPermissionOptions("full-access", "/repo")).toEqual({
      approvalPolicy: "never",
      sandboxPolicy: { type: "dangerFullAccess" },
    });
  });

  it("auto-accepts approval requests in full-access goals while preserving user input questions", async () => {
    const thread = {
      id: "cx-full-access-permissions",
      parentThreadId: null,
      preview: "permissions",
      name: "permissions",
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: null,
      cwd: "/repo",
      source: { custom: "customer-agent" },
      turns: [],
    };
    let notification: (message: any) => void = () => undefined;
    let serverRequest: (message: any) => void = () => undefined;
    let turnStarted = false;
    const responses: Array<{ id: unknown; result: unknown }> = [];
    const client = {
      onNotification: (handler: typeof notification) => {
        notification = handler;
        return () => undefined;
      },
      onExit: () => () => undefined,
      setServerRequestHandler: (handler: typeof serverRequest) => {
        serverRequest = handler;
      },
      respond: (id: unknown, result: unknown) => {
        responses.push({ id, result });
      },
      respondError: () => undefined,
      request: async (method: string) => {
        if (method === "thread/read" || method === "thread/resume") return { thread };
        if (method === "thread/goal/set") return { goal: { status: "active" } };
        if (method === "turn/start") {
          turnStarted = true;
          return { turn: { id: "turn-full-access" } };
        }
        if (method === "thread/unsubscribe") return {};
        throw new Error(`unexpected request: ${method}`);
      },
      dispose: async () => undefined,
    };
    const adapter = new CodexRuntimeAdapter({ client: client as never, sessionRoot: "/tmp" });
    const iterator = adapter.run(thread.id, "continue", undefined, undefined, undefined, {
      permissionMode: "full-access",
      brokerRunId: "run-full-access",
      goal: { id: "goal-full-access", objective: "finish the target" },
    })[Symbol.asyncIterator]();
    let nextEventSettled = false;
    const nextEvent = iterator.next().then((result) => {
      nextEventSettled = true;
      return result;
    });
    for (let attempt = 0; attempt < 150 && !turnStarted; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(turnStarted).toBe(true);

    serverRequest({
      id: "legacy-command",
      method: "item/commandExecution/requestApproval",
      params: { threadId: thread.id, command: "pwd" },
    });
    serverRequest({
      id: "scoped-permissions",
      method: "item/permissions/requestApproval",
      params: {
        threadId: thread.id,
        permissions: { filesystem: { paths: ["/repo/src"] } },
      },
    });

    expect(responses).toEqual([
      { id: "legacy-command", result: { decision: "accept" } },
      {
        id: "scoped-permissions",
        result: {
          permissions: { filesystem: { paths: ["/repo/src"] } },
          scope: "turn",
        },
      },
    ]);
    expect(nextEventSettled).toBe(false);

    serverRequest({
      id: "user-input",
      method: "item/tool/requestUserInput",
      params: {
        threadId: thread.id,
        questions: [{ id: "choice", question: "Which option?", options: null }],
      },
    });
    await expect(nextEvent).resolves.toMatchObject({
      value: {
        type: "ask_user",
        questionId: "native:run-full-access:user-input",
        question: "Which option?",
      },
    });
    await expect(adapter.answerQuestion(
      "native:run-full-access:user-input",
      { answer: "Continue" },
    )).resolves.toBe(true);
    expect(responses.at(-1)).toEqual({
      id: "user-input",
      result: { answers: { choice: { answers: ["Continue"] } } },
    });

    notification({ method: "turn/interrupt", params: { threadId: thread.id, turnId: "turn-full-access" } });
    await expect(iterator.next()).resolves.toMatchObject({
      value: { type: "error", code: "NATIVE_PROTOCOL_ERROR" },
    });
  });

  it("answers v2 permission requests with only the requested subset and keeps the turn alive after resolution", async () => {
    const thread = {
      id: "cx-v2-permissions",
      parentThreadId: null,
      preview: "permissions",
      name: "permissions",
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: null,
      cwd: "/repo",
      source: { custom: "customer-agent" },
      turns: [],
    };
    let notification: (message: any) => void = () => undefined;
    let serverRequest: (message: any) => void = () => undefined;
    let turnStarted = false;
    const responses: Array<{ id: unknown; result: unknown }> = [];
    const resolved: string[] = [];
    const client = {
      onNotification: (handler: typeof notification) => {
        notification = handler;
        return () => undefined;
      },
      onExit: () => () => undefined,
      setServerRequestHandler: (handler: typeof serverRequest) => {
        serverRequest = handler;
      },
      respond: (id: unknown, result: unknown) => {
        responses.push({ id, result });
      },
      respondError: () => undefined,
      request: async (method: string) => {
        if (method === "thread/read" || method === "thread/resume") return { thread };
        if (method === "turn/start") {
          turnStarted = true;
          return { turn: { id: "turn-v2" } };
        }
        if (method === "thread/unsubscribe") return {};
        throw new Error(`unexpected request: ${method}`);
      },
      dispose: async () => undefined,
    };
    const adapter = new CodexRuntimeAdapter({
      client: client as never,
      sessionRoot: "/tmp",
      onApprovalResolved: (questionId) => resolved.push(questionId),
    });
    const iterator = adapter.run(thread.id, "allow scoped access", undefined, undefined, undefined, {
      permissionMode: "request-approval",
      brokerRunId: "run-v2",
    })[Symbol.asyncIterator]();
    const nextQuestion = iterator.next();
    for (let attempt = 0; attempt < 150 && !turnStarted; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(turnStarted).toBe(true);

    serverRequest({
      id: "request-v2",
      method: "item/permissions/requestApproval",
      params: {
        threadId: thread.id,
        permissions: {
          filesystem: { paths: ["/repo/src"] },
          network: { hosts: ["api.example.test"] },
        },
        reason: "Need the requested scoped permissions",
      },
    });
    const question = await nextQuestion;
    expect(question.value).toMatchObject({
      type: "ask_user",
      questionId: "native:run-v2:request-v2",
    });

    await expect(adapter.answerQuestion("native:run-v2:request-v2", { answer: "本会话允许" })).resolves.toBe(true);
    expect(responses).toEqual([{
      id: "request-v2",
      result: {
        permissions: {
          filesystem: { paths: ["/repo/src"] },
          network: { hosts: ["api.example.test"] },
        },
        scope: "session",
      },
    }]);
    expect(responses[0].result).not.toHaveProperty("decision");

    const nextResolvedQuestion = iterator.next();
    serverRequest({
      id: "request-v2-resolved",
      method: "item/permissions/requestApproval",
      params: {
        threadId: thread.id,
        permissions: { filesystem: { paths: ["/repo/read-only"] } },
      },
    });
    await expect(nextResolvedQuestion).resolves.toMatchObject({
      value: { type: "ask_user", questionId: "native:run-v2:request-v2-resolved" },
    });
    notification({ method: "serverRequest/resolved", params: { requestId: "request-v2-resolved" } });
    expect(resolved).toEqual(["native:run-v2:request-v2-resolved"]);

    let secondSettled = false;
    const nextTerminal = iterator.next().then((result) => {
      secondSettled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(secondSettled).toBe(false);
    notification({ method: "turn/interrupt", params: { threadId: thread.id, turnId: "turn-v2" } });
    await expect(nextTerminal).resolves.toMatchObject({
      value: { type: "error", code: "NATIVE_PROTOCOL_ERROR" },
    });
  });
});

describe("Codex session archive", () => {
  it("archives the native thread through the app-server protocol", async () => {
    const request = vi.fn(async () => ({}));
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: () => () => undefined,
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request,
      } as never,
    });

    await expect(adapter.archiveSession("thread-1")).resolves.toBeUndefined();

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("thread/archive", { threadId: "thread-1" });
  });

  it("lets the caller hide an indexed thread whose rollout has already disappeared", async () => {
    const request = vi.fn()
      .mockRejectedValueOnce(new RuntimeSessionError("no rollout found for thread id thread-1", "NATIVE_PROTOCOL_ERROR"))
      .mockRejectedValueOnce(new RuntimeSessionError("no rollout found for thread id another-thread", "NATIVE_PROTOCOL_ERROR"));
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: () => () => undefined,
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request,
      } as never,
    });

    await expect(adapter.archiveSession("thread-1")).resolves.toBeUndefined();
    await expect(adapter.archiveSession("thread-1")).rejects.toThrow("another-thread");
  });
});

describe("Codex transcript watch paths", () => {
  it("returns only real transcript files contained by the configured session root", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-watch-root-"));
    const outside = await mkdtemp(join(tmpdir(), "codex-watch-outside-"));
    temporaryDirectories.push(root, outside);
    const transcript = join(root, "2026", "session.jsonl");
    await mkdir(join(root, "2026"));
    await writeFile(transcript, "{}\n");
    const outsideTranscript = join(outside, "session.jsonl");
    await writeFile(outsideTranscript, "{}\n");
    let reportedPath = transcript;
    const client = {
      onNotification: () => () => undefined,
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async () => ({ thread: { path: reportedPath } }),
    };
    const adapter = new CodexRuntimeAdapter({ client: client as never, sessionRoot: root });

    await expect(adapter.getSessionWatchPath("thread-1")).resolves.toBe(await realpath(transcript));
    reportedPath = outsideTranscript;
    await expect(adapter.getSessionWatchPath("thread-1")).resolves.toBeNull();
  });
});

async function drain<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

describe("Codex model & reasoning-effort overrides", () => {
  const baseThread = {
    id: "cx-model",
    parentThreadId: null,
    preview: "model",
    name: "model",
    createdAt: 1_788_220_800,
    updatedAt: 1_788_220_800,
    status: { type: "idle" },
    path: null,
    cwd: "/tmp",
    source: { custom: "customer-agent" },
    turns: [],
  };

  function clientFor(requests: Array<{ method: string; params: any }>) {
    let notify: (message: any) => void = () => undefined;
    return {
      onNotification: (handler: typeof notify) => {
        notify = handler;
        return () => undefined;
      },
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string, params: any) => {
        requests.push({ method, params });
        if (method === "thread/read") return { thread: baseThread };
        if (method === "thread/resume") return { thread: baseThread };
        if (method === "model/list") {
          return {
            data: [
              { id: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", description: "Latest", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }, { reasoningEffort: "xhigh" }] },
              { id: "secret", hidden: true },
              { id: "plain-model" },
            ],
          };
        }
        if (method === "turn/start") {
          queueMicrotask(() => notify({
            method: "turn/completed",
            params: { threadId: baseThread.id, turn: { id: "turn-model", status: "completed", items: [] } },
          }));
          return { turn: { id: "turn-model" } };
        }
        if (method === "thread/unsubscribe") return {};
        throw new Error(`unexpected request: ${method}`);
      },
    };
  }

  it("forwards per-run model and effort onto turn/start", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({ client: clientFor(requests) as never });
    await drain(adapter.run("cx-model", "hi", undefined, undefined, undefined, {
      model: { id: "gpt-5.6-sol" },
      reasoningEffort: "xhigh",
    }));
    const turnStart = requests.find((request) => request.method === "turn/start");
    expect(turnStart?.params.model).toBe("gpt-5.6-sol");
    expect(turnStart?.params.effort).toBe("xhigh");
  });

  it("omits model and effort when the run carries none", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({ client: clientFor(requests) as never });
    await drain(adapter.run("cx-model", "hi"));
    const turnStart = requests.find((request) => request.method === "turn/start");
    expect(turnStart?.params.model).toBeUndefined();
    expect(turnStart?.params.effort).toBeUndefined();
  });

  it("lists connection models with supported reasoning efforts and drops hidden rows", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({ client: clientFor(requests) as never });
    const models = await adapter.listModels();
    expect(requests.find((request) => request.method === "model/list")).toBeTruthy();
    expect(models).toEqual([
      {
        id: "gpt-5.6-sol",
        displayName: "GPT-5.6-Sol",
        description: "Latest",
        reasoningEfforts: ["low", "medium", "high", "xhigh"],
      },
      { id: "plain-model", displayName: "plain-model" },
    ]);
  });

  it("surfaces the nested app-server error and unwraps provider error JSON", async () => {
    const client = clientForNotifications([
      {
        method: "error",
        params: {
          threadId: baseThread.id,
          turnId: "turn-model",
          error: {
            message: JSON.stringify({
              error: {
                message: "The 'mimo-v2.5-free' model is not supported when using Codex with a ChatGPT account.",
                type: "invalid_request_error",
              },
            }),
          },
          willRetry: false,
        },
      },
    ]);
    const adapter = new CodexRuntimeAdapter({ client: client as never });

    await expect(drain(adapter.run(baseThread.id, "hi"))).resolves.toEqual([
      {
        type: "error",
        message: "The 'mimo-v2.5-free' model is not supported when using Codex with a ChatGPT account.",
      },
    ]);
  });

  it("keeps the turn open for retriable app-server errors", async () => {
    const client = clientForNotifications([
      {
        method: "error",
        params: {
          threadId: baseThread.id,
          turnId: "turn-model",
          error: { message: "temporary overload" },
          willRetry: true,
        },
      },
      {
        method: "turn/completed",
        params: {
          threadId: baseThread.id,
          turn: { id: "turn-model", status: "completed", items: [] },
        },
      },
    ]);
    const adapter = new CodexRuntimeAdapter({ client: client as never });

    await expect(drain(adapter.run(baseThread.id, "hi"))).resolves.toEqual([
      { type: "done", finalText: "" },
    ]);
  });

  function clientForNotifications(notifications: Array<{ method: string; params: Record<string, unknown> }>) {
    let notify: (message: any) => void = () => undefined;
    return {
      onNotification: (handler: typeof notify) => {
        notify = handler;
        return () => undefined;
      },
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string) => {
        if (method === "thread/read") return { thread: baseThread };
        if (method === "thread/resume") return { thread: baseThread };
        if (method === "turn/start") {
          queueMicrotask(() => notifications.forEach((notification) => notify(notification)));
          return { turn: { id: "turn-model" } };
        }
        if (method === "thread/unsubscribe") return {};
        throw new Error(`unexpected request: ${method}`);
      },
    };
  }
});

describe("Codex occupied-session takeover", () => {
  const occupiedThread = {
    id: "cx-occupied",
    parentThreadId: null,
    preview: "occupied",
    name: "occupied",
    createdAt: 1_788_220_800,
    updatedAt: 1_788_220_800,
    status: { type: "idle" },
    path: "D:\\project\\.codex\\rollout.jsonl",
    cwd: "D:\\project",
    source: "desktop",
    turns: [],
  };

  function buildAdapter(
    requests: Array<{ method: string; params: any }>,
    options: { resumeError?: Error; turnCompleted?: boolean; desktopTools?: Pick<CodexDesktopTools, "connect">; platform?: NodeJS.Platform; mode?: "desktop" | "shared" } = {},
  ) {
    let notify: (message: any) => void = () => undefined;
    const client = {
      mode: options.mode,
      onNotification: (handler: typeof notify) => {
        notify = handler;
        return () => undefined;
      },
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string, params: any) => {
        requests.push({ method, params });
        if (method === "thread/read") return { thread: occupiedThread };
        if (method === "thread/resume") {
          if (options.resumeError) throw options.resumeError;
          return { thread: occupiedThread };
        }
        if (method === "turn/start") {
          if (options.turnCompleted) {
            queueMicrotask(() => notify({
              method: "turn/completed",
              params: { threadId: occupiedThread.id, turn: { id: "turn-occupied", status: "completed", items: [] } },
            }));
          }
          return { turn: { id: "turn-occupied" } };
        }
        if (method === "thread/unsubscribe") return {};
        throw new Error(`unexpected request: ${method}`);
      },
    };
    return new CodexRuntimeAdapter({
      client: client as never,
      desktopTools: options.desktopTools ?? null,
      platform: options.platform ?? "win32",
      sessionRoot: "C:\\Users\\test\\.codex\\sessions",
      rolloutActivityReader: {
        readMany: async (paths: Iterable<string>) => new Map([...paths].map((path) => [path, "running" as const])),
      },
    });
  }

  it("attempts the takeover even while the rollout is externally occupied", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = buildAdapter(requests, { turnCompleted: true });

    // A stale owned-externally marker must not refuse the run; the app-server
    // writer lock is the authority.
    const events = await drain(adapter.run(occupiedThread.id, "接管试试"));

    expect(requests.map(({ method }) => method)).toEqual([
      "thread/read",
      "thread/resume",
      "turn/start",
      "thread/unsubscribe",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "done" });
  });

  it("explicitly unsubscribes when releasing a session to Codex Desktop", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = buildAdapter(requests);

    await adapter.release(occupiedThread.id);

    expect(requests).toEqual([{
      method: "thread/unsubscribe",
      params: { threadId: occupiedThread.id },
    }]);
  });

  it("surfaces a writer-lock failure as an occupied error event", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = buildAdapter(requests, {
      // The app-server client maps writer-lock responses to this error.
      resumeError: new RuntimeSessionError("Thread is already loaded by another client", "SESSION_OCCUPIED"),
    });

    // Yielded as a terminal event so the UI can offer the manual
    // "以副本继续" recovery flow.
    const events = await drain(adapter.run(occupiedThread.id, "hello"));
    expect(events).toEqual([expect.objectContaining({ type: "error", code: "SESSION_OCCUPIED" })]);
    expect(requests.some(({ method }) => method === "turn/start")).toBe(false);
  });

  it("continues the original Desktop-owned thread without forking or starting a competing writer", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const read = vi.fn().mockResolvedValueOnce({ turns: [] }).mockResolvedValue({ thread: { status: { type: "idle" } }, turns: [{
      id: "desktop-turn", status: "completed", items: [
        { type: "userMessage", id: "u1", content: [{ type: "text", text: "hello" }] },
        { type: "agentMessage", id: "a1", text: "original reply" },
      ],
    }] });
    const send = vi.fn(); const close = vi.fn();
    const connect = vi.fn().mockResolvedValue({ read, send, close });
    const adapter = buildAdapter(requests, {
      resumeError: new RuntimeSessionError("active writer", "SESSION_OCCUPIED"), desktopTools: { connect },
    });
    const events = await drain(adapter.run(occupiedThread.id, "hello"));
    expect(connect).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledWith(occupiedThread.id, occupiedThread.cwd);
    expect(send).toHaveBeenCalledOnce();
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "original reply", forkPoint: { turnId: "desktop-turn" } });
    expect(requests.some(({ method }) => method === "turn/start" || method === "thread/fork")).toBe(false);
  });

  it("does not forward non-occupancy failures or weaken a requested approval policy", async () => {
    const connect = vi.fn().mockResolvedValue({ close: vi.fn(), read: vi.fn(), send: vi.fn() });
    const adapter = buildAdapter([], { resumeError: new RuntimeSessionError("active writer", "SESSION_OCCUPIED"), desktopTools: { connect } });
    const events = await drain(adapter.run(occupiedThread.id, "hello", undefined, undefined, undefined, { permissionMode: "request-approval" }));
    expect(events.at(-1)).toMatchObject({ type: "error", code: "OPERATION_NOT_SUPPORTED" });
    expect((await connect.mock.results[0].value).send).not.toHaveBeenCalled();
    connect.mockClear();
    const failed = buildAdapter([], { resumeError: new RuntimeSessionError("broken", "NATIVE_PROTOCOL_ERROR"), desktopTools: { connect } });
    expect((await drain(failed.run(occupiedThread.id, "hello"))).at(-1)).toMatchObject({ type: "error", code: "NATIVE_PROTOCOL_ERROR" });
    expect(connect).not.toHaveBeenCalled();
  });

  it.each(["desktop", "shared"] as const)("preserves the macOS %s app-server continuation path", async mode => {
    const requests: Array<{ method: string; params: any }> = [];
    const connect = vi.fn();
    const adapter = buildAdapter(requests, { platform: "darwin", mode, turnCompleted: true, desktopTools: { connect } });
    const events = await drain(adapter.run(occupiedThread.id, "continue on Mac"));
    expect(requests.map(({ method }) => method)).toEqual([
      "thread/read", "thread/resume", "turn/start", "thread/unsubscribe",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect(connect).not.toHaveBeenCalled();
  });

  it("preserves macOS writer-lock errors without probing the Windows bridge", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const connect = vi.fn();
    const adapter = buildAdapter(requests, {
      platform: "darwin", resumeError: new RuntimeSessionError("active writer", "SESSION_OCCUPIED"), desktopTools: { connect },
    });
    const events = await drain(adapter.run(occupiedThread.id, "continue on Mac"));
    expect(events).toEqual([expect.objectContaining({ type: "error", code: "SESSION_OCCUPIED", message: "active writer" })]);
    expect(connect).not.toHaveBeenCalled();
    expect(requests.some(({ method }) => method === "turn/start" || method === "thread/fork")).toBe(false);
  });
});

describe("Codex metadata summaries", () => {
  it("reads engine-thread metadata without requesting transcript turns", async () => {
    const thread = {
      id: "cx-metadata",
      parentThreadId: null,
      preview: "metadata",
      name: "metadata",
      createdAt: 1_788_220_800,
      updatedAt: 1_788_220_800,
      status: { type: "idle" },
      path: "C:\\project\\.codex\\rollout.jsonl",
      cwd: "C:\\project",
      source: "desktop",
      turns: [{ id: "must-not-be-used", items: [] }],
    };
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({
      client: {
        onNotification: () => () => undefined,
        onExit: () => () => undefined,
        setServerRequestHandler: () => undefined,
        request: async (method: string, params: any) => {
          requests.push({ method, params });
          return { thread };
        },
      } as never,
      platform: "win32",
      sessionRoot: "C:\\Users\\test\\.codex\\sessions",
    });

    await expect(adapter.getSessionSummary(thread.id)).resolves.toMatchObject({
      id: `runtime:codex:${Buffer.from(thread.id).toString("base64url")}`,
      title: "metadata",
    });
    expect(requests).toEqual([{
      method: "thread/read",
      params: { threadId: thread.id, includeTurns: false },
    }]);
  });
});

describe("Codex native paged history", () => {
  const turn = (id: string, index: number, withTool = false) => ({
    id,
    status: "completed",
    items: [
      { type: "userMessage", id: `u-${id}`, content: [{ type: "text", text: `q-${id}`, text_elements: [] }] },
      ...(withTool ? [{ type: "commandExecution", id: `call-${id}`, command: "pwd", cwd: "/repo", aggregatedOutput: `out-${id}` }] : []),
      { type: "agentMessage", id: `a-${id}`, text: `s-${id}` },
    ],
  });
  const turns = [
    turn("t1", 1, true),
    turn("t2", 2),
    turn("t3", 3),
    turn("t4", 4, true),
    turn("t5", 5),
  ];
  const baseThread = {
    id: "cx-paged",
    parentThreadId: null,
    preview: "paged",
    name: "paged",
    createdAt: 1_788_220_800,
    updatedAt: 1_788_220_800,
    status: { type: "idle" },
    path: null,
    cwd: "/tmp",
    source: { custom: "customer-agent" },
    turns: [] as any[],
  };

  function pagingClientFor(
    requests: Array<{ method: string; params: any }>,
    opts: {
      failTurnsList?: boolean;
      turnsListErrors?: Error[];
      sourceTurns?: any[];
      summaryPageSize?: number;
      threadStatus?: string;
      getThreadStatus?: () => string;
      threadPath?: string;
    } = {},
  ) {
    let notify: (message: any) => void = () => undefined;
    return {
      pid: undefined,
      emit: (method: string, params: Record<string, unknown>) => notify({ method, params }),
      onNotification: (handler: typeof notify) => { notify = handler; return () => undefined; },
      onExit: () => () => undefined,
      setServerRequestHandler: () => undefined,
      request: async (method: string, params: any) => {
        requests.push({ method, params });
        if (method === "thread/read" && params.includeTurns === false) {
          return {
            thread: {
              ...baseThread,
              path: opts.threadPath ?? baseThread.path,
              status: { type: opts.getThreadStatus?.() ?? opts.threadStatus ?? baseThread.status.type },
            },
          };
        }
        if (method === "thread/turns/list") {
          if (opts.failTurnsList) {
            throw new RuntimeSessionError(
              "unknown method: thread/turns/list",
              "NATIVE_PROTOCOL_ERROR",
            );
          }
          const turnsListError = opts.turnsListErrors?.shift();
          if (turnsListError) throw turnsListError;
          const desc = [...(opts.sourceTurns ?? turns)].reverse();
          const start = params.cursor ? Number(params.cursor.replace("c", "")) : 0;
          const limit = params.itemsView === "summary"
            ? Math.min(params.limit ?? 25, opts.summaryPageSize ?? Infinity)
            : params.limit ?? 5;
          const slice = desc.slice(start, start + limit);
          const nextIndex = start + slice.length;
          return {
            data: params.itemsView === "summary"
              ? slice.map((t) => ({
                ...t,
                items: [
                  t.items.find((i: any) => i.type === "userMessage"),
                  [...t.items].reverse().find((i: any) => i.type === "agentMessage"),
                ].filter(Boolean),
              })) : slice,
            nextCursor: nextIndex < desc.length ? `c${nextIndex}` : null,
          };
        }
        throw new Error(`unexpected request: ${method}`);
      },
    };
  }

  it("serves the latest window without a full thread/read, in rollout order", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor(requests) as never });
    const detail = await adapter.getSessionPaged("cx-paged", { limit: 2 });

    expect(requests.some((r) => r.method === "thread/read" && r.params.includeTurns === true)).toBe(false);
    expect(detail.messages.map((m) => (typeof m.content === "string" ? m.content : ""))).toEqual(["q-t5", "s-t5"]);
    expect(detail.history).toMatchObject({ totalItems: 10, pageSize: 2, hasMore: true, kind: "latest", nextCursor: "history.v1.8" });
  });

  it("includes every native summary page in history and the query index", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, { summaryPageSize: 2 }) as never,
    });

    const latest = await adapter.getSessionPaged("cx-paged", { limit: 2, view: "core" });
    expect(latest.messages.map(message => message.content)).toEqual(["q-t5", "s-t5"]);
    expect(latest.history).toMatchObject({ totalItems: 10, olderCursor: "history.v1.8" });

    const older = await adapter.getSessionPaged("cx-paged", {
      before: latest.history!.olderCursor!, limit: 8, view: "core",
    });
    expect(older.messages.map(message => message.content)).toEqual([
      "q-t1", "s-t1", "q-t2", "s-t2", "q-t3", "s-t3", "q-t4", "s-t4",
    ]);
    expect(older.history).toMatchObject({ hasMore: false, olderCursor: null });

    const index = await adapter.getQueryIndex("cx-paged");
    expect(index?.entries.map(entry => entry.preview)).toEqual(["q-t1", "q-t2", "q-t3", "q-t4", "q-t5"]);
    const earliest = await adapter.getSessionPaged("cx-paged", {
      anchor: index!.entries[0].pageToken, limit: 1, view: "core",
    });
    expect(earliest.messages.map(message => message.content)).toEqual(["q-t1", "s-t1"]);
    expect(requests.some(({ params }) => params.itemsView === "full" || params.includeTurns === true)).toBe(false);
  });

  it("treats a one-item latest core window as the complete latest turn", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor(requests) as never });

    const detail = await adapter.getSessionPaged("cx-paged", { limit: 1, view: "core" });

    expect(detail.messages.map((message) => message.content)).toEqual(["q-t5", "s-t5"]);
    expect(detail.history).toMatchObject({
      totalItems: 10,
      pageSize: 2,
      hasMore: true,
      nextCursor: "history.v1.8",
      delivery: "core",
    });
    expect(requests.some((request) => (
      request.method === "thread/read" && request.params.includeTurns === true
    ))).toBe(false);
  });

  it("reads the latest summary while occupancy inspection is still pending", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    let releaseOccupancy!: (files: Set<string>) => void;
    const openFiles = vi.spyOn(nativeProcesses, "listOpenSessionFiles").mockReturnValue(
      new Promise<Set<string>>((resolve) => { releaseOccupancy = resolve; }),
    );
    try {
      const adapter = new CodexRuntimeAdapter({ client: pagingClientFor(requests) as never });
      const pending = adapter.getSessionPaged("cx-paged", { limit: 1, view: "core" });
      await vi.waitFor(() => expect(requests.some(({ method }) => method === "thread/turns/list")).toBe(true));
      releaseOccupancy(new Set());
      const detail = await pending;
      expect(detail.messages.map((message) => message.content)).toEqual(["q-t5", "s-t5"]);
      expect(detail.history?.delivery).toBe("core");
      expect(requests.some(({ method, params }) => method === "thread/read" && params.includeTurns === true)).toBe(false);
    } finally {
      releaseOccupancy(new Set());
      openFiles.mockRestore();
    }
  });

  it("includes durable native timing in core pages without hydrating execution details", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-completion-timing-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "rollout.jsonl");
    await writeFile(path, `${JSON.stringify({ type: "event_msg", payload: {
      type: "task_complete", turn_id: "t5", duration_ms: 2967665,
    } })}\n`);
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, { threadPath: path }) as never,
    });
    const detail = await adapter.getSessionPaged("cx-paged", { limit: 1, view: "core" });
    expect(detail.messages[0].presentation).toMatchObject({
      executionTrace: { turnId: "t5", segmentIndex: 0 }, completionDurationMs: 2967665,
    });
    expect(detail.history).toMatchObject({ totalItems: 10, pageSize: 2, nextCursor: "history.v1.8" });
    const older = await adapter.getSessionPaged("cx-paged", {
      limit: 1, view: "core", before: detail.history?.nextCursor ?? undefined,
    });
    expect(older.messages.every(message => message.presentation?.completionDurationMs === undefined)).toBe(true);
    expect(requests.some(request => request.params.itemsView === "full" || request.params.includeTurns === true)).toBe(false);
  });

  it("shows a native goal before its answer in core and full history", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-native-goal-history-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "rollout.jsonl");
    const goalTurn = turn("goal-turn", 1);
    goalTurn.items = goalTurn.items.filter((item) => item.type !== "userMessage");
    await writeFile(path, [
      JSON.stringify({ type: "event_msg", payload: {
        type: "thread_goal_updated",
        goal: { objective: "verify Windows plan", status: "active", createdAt: 10 },
      } }),
      JSON.stringify({ type: "event_msg", payload: {
        type: "task_started", turn_id: "goal-turn", turn_attribution: { turn_trigger: "goal" },
      } }),
      "",
    ].join("\n"));
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor([], { sourceTurns: [goalTurn], threadPath: path }) as never,
    });
    const core = await adapter.getSessionPaged("cx-paged", { limit: 1, view: "core" });
    expect(core.messages.map((message) => message.content)).toEqual([
      "verify Windows plan", "s-goal-turn",
    ]);
    expect(core.history).toMatchObject({ totalItems: 2, pageSize: 2 });
    const full = await adapter.getSessionPaged("cx-paged", { limit: 10 });
    expect(full.messages.filter((message) => message.role === "user").map((message) => message.content))
      .toEqual(["verify Windows plan"]);
  });

  it.each([false, true])("shares the native goal input across core and full history (repeated input: %s)", async (repeat) => {
    const directory = await mkdtemp(join(tmpdir(), "codex-native-goal-input-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "rollout.jsonl");
    const earlierTurn = turn("earlier", 1);
    const goalTurn = turn("goal-turn", 2);
    const goal = "继续提交";
    const inputs = ["goal-input", ...(repeat ? ["follow-up-input"] : [])].map(id => ({
      type: "userMessage",
      id,
      content: [{ type: "text", text: goal, text_elements: [] }],
    }));
    goalTurn.items = [...inputs, ...goalTurn.items.filter(item => item.type !== "userMessage")];
    await writeFile(path, [
      { type: "thread_goal_updated", goal: { objective: goal, status: "active", createdAt: 10 } },
      { type: "task_started", turn_id: goalTurn.id, turn_attribution: { turn_trigger: "goal" } },
      ...inputs.map(item => ({ type: "item_completed", turn_id: goalTurn.id, item: { ...item, type: "UserMessage" } })),
    ].map(payload => JSON.stringify({ type: "event_msg", payload })).join("\n") + "\n");
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor([], { sourceTurns: [earlierTurn, goalTurn], threadPath: path }) as never,
    });
    const core = await adapter.getSessionPaged("cx-paged", { limit: 10, view: "core" });
    const full = await adapter.getSessionPaged("cx-paged", { limit: 10 });
    const visible = (messages: typeof core.messages) => messages.filter(message => (
      message.role === "user" || message.role === "assistant" && !message.toolCalls?.length
    ));
    for (const page of [core, full]) {
      expect(visible(page.messages).map(message => message.content))
        .toEqual(["q-earlier", "s-earlier", ...inputs.map(() => goal), "s-goal-turn"]);
      expect(page.history?.totalItems).toBe(4 + Number(repeat));
      const goalInputs = page.messages.filter(message => message.role === "user" && message.content === goal);
      expect(goalInputs.map(message => message.presentation?.isGoal)).toEqual([true, ...(repeat ? [undefined] : [])]);
    }
    expect(visible(full.messages).map(message => message.historyId))
      .toEqual(visible(core.messages).map(message => message.historyId));
  });

  it.each([true, false])("pairs only a recorded handoff with the first goal input before paging and indexing (recorded=%s)", async recorded => {
    const directory = await mkdtemp(join(tmpdir(), "codex-handoff-goal-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "rollout.jsonl");
    const goalTurn = turn("switched", 1);
    const objective = "继续完成目标";
    const summaryText = "[引擎切换上下文交接 · ZCode → codex]\n历史内容";
    const first = { type: "userMessage", id: "handoff-input",
      content: [{ type: "text", text: summaryText + HANDOFF_INPUT_SEPARATOR + objective, text_elements: [] }] };
    const followUp = { type: "userMessage", id: "explicit-follow-up", content: [{ type: "text", text: objective, text_elements: [] }] };
    goalTurn.items = [first, followUp, ...goalTurn.items.filter(item => item.type !== "userMessage")];
    await writeFile(path, [
      { type: "thread_goal_updated", goal: { objective, status: "active", createdAt: 10 } },
      { type: "task_started", turn_id: goalTurn.id, turn_attribution: { turn_trigger: "goal" } },
      ...[first, followUp].map(item => ({ type: "item_completed", turn_id: goalTurn.id, item })),
    ].map(payload => JSON.stringify({ type: "event_msg", payload })).join("\n") + "\n");
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor([], { sourceTurns: [goalTurn], threadPath: path }) as never,
      threadHandoffs: () => recorded ? [{ summaryText }] : [],
    });
    const core = await adapter.getSessionPaged("cx-paged", { view: "core", limit: 10 });
    const full = await adapter.getSessionPaged("cx-paged", { limit: 10 });
    const index = await adapter.getQueryIndex("cx-paged");
    for (const page of [core, full]) {
      const users = cleanEngineHistory(page.messages, recorded ? [{ summaryText }] : []).filter(message => message.role === "user");
      expect(users.map(message => [message.content, message.presentation?.isGoal, message.presentation?.executionTrace?.segmentIndex]))
        .toEqual(recorded ? [[objective, true, 0], [objective, undefined, 1]] : [
          [objective, true, 0], [first.content[0].text, undefined, 1], [objective, undefined, 2],
        ]);
      expect(index?.entries.map(entry => entry.messageId)).toEqual(users.map(message => message.historyId));
      expect(page.history?.totalItems).toBe(recorded ? 3 : 4);
    }
  });

  it("restores every durable user message when Codex steers input into one turn", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-steered-core-history-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "rollout.jsonl");
    const steeredTurn = turn("steered", 1);
    steeredTurn.items = [
      steeredTurn.items[0],
      {
        type: "commandExecution",
        id: "call-before-steer",
        command: "pwd",
        cwd: "/repo",
        aggregatedOutput: "/repo",
      },
      {
        type: "userMessage",
        id: "user-follow-up",
        content: [{ type: "text", text: "follow-up", text_elements: [] }],
      },
      {
        type: "commandExecution",
        id: "call-after-steer",
        command: "bun test",
        cwd: "/repo",
        aggregatedOutput: "passed",
      },
      steeredTurn.items.at(-1)!,
    ];
    const durableUser = (id: string, text: string) => JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "steered",
        item: { type: "UserMessage", id, content: [{ type: "text", text, text_elements: [] }] },
      },
    });
    await writeFile(path, [
      durableUser(String(steeredTurn.items[0].id), "q-steered"),
      durableUser("user-follow-up", "follow-up"),
      "",
    ].join("\n"));
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, { sourceTurns: [steeredTurn], threadPath: path }) as never,
    });

    const detail = await adapter.getSessionPaged("cx-paged", { limit: 1, view: "core" });

    expect(detail.messages.map((message) => message.content)).toEqual([
      "q-steered",
      "follow-up",
      "s-steered",
    ]);
    expect(detail.messages.filter((message) => message.role === "user").map((message) => (
      message.presentation?.executionTrace
    ))).toEqual([
      { turnId: "steered", segmentIndex: 0 },
      { turnId: "steered", segmentIndex: 1 },
    ]);
    expect(detail.history).toMatchObject({ totalItems: 3, pageSize: 3, hasMore: false });
    expect(requests.filter((request) => request.params.itemsView === "full")).toHaveLength(0);

    const trace = await adapter.getSessionPaged("cx-paged", {
      view: "trace",
      revision: detail.history?.revision,
      turnId: "steered",
    });
    expect(trace.messages.filter((message) => message.toolCalls?.length).map((message) => ({
      id: message.toolCalls?.[0].id,
      trace: message.presentation?.executionTrace,
    }))).toEqual([
      { id: "call-before-steer", trace: { turnId: "steered", segmentIndex: 0 } },
      { id: "call-after-steer", trace: { turnId: "steered", segmentIndex: 1 } },
    ]);
  });

  it("does not expose an unphased running agent summary as a final answer", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const liveTurn = turn("live", 1);
    liveTurn.status = "inProgress";
    liveTurn.items = [
      liveTurn.items[0],
      { type: "agentMessage", id: "commentary-live", text: "正在检查文件" },
    ];
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, {
        sourceTurns: [liveTurn],
        threadStatus: "active",
      }) as never,
    });

    const detail = await adapter.getSessionPaged("cx-paged", { limit: 10, view: "core" });

    expect(detail.messages.map((message) => message.content)).toEqual(["q-live"]);
    expect(detail.history).toMatchObject({ totalItems: 1, pageSize: 1, delivery: "core" });
  });

  it("keeps a durable final answer visible before task_complete reaches native summary history", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-finalizing-history-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "rollout.jsonl");
    const liveTurn = turn("live", 1);
    liveTurn.status = "inProgress";
    liveTurn.items = [
      liveTurn.items[0],
      { type: "agentMessage", id: "final-live", text: "durable final" },
    ];
    await writeFile(path, [
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "live" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          id: "final-live",
          role: "assistant",
          content: [{ type: "output_text", text: "durable final" }],
          phase: "final_answer",
          internal_chat_message_metadata_passthrough: { turn_id: "live" },
        },
      }),
      "",
    ].join("\n"));
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, {
        sourceTurns: [liveTurn],
        threadStatus: "active",
        threadPath: path,
      }) as never,
    });

    const detail = await adapter.getSessionPaged("cx-paged", { limit: 2, view: "core" });

    expect(detail.status).toBe("idle");
    expect(detail.messages.map((message) => message.content)).toEqual(["q-live", "durable final"]);
    expect(detail.history).toMatchObject({ totalItems: 2, pageSize: 2, delivery: "core" });
    expect(requests.filter((request) => request.params.itemsView === "full")).toHaveLength(0);
  });

  it("restores completed compactions in order without exposing their raw output or ending an active turn", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-compaction-history-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "rollout.jsonl");
    const turnId = "live";
    const firstInput = turn(turnId, 1).items[0];
    const firstMarker = { type: "contextCompaction", id: "compact-1" };
    const followUp = { type: "UserMessage", id: "u-follow", content: [{ type: "text", text: "继续" }] };
    const completedItem = (item: Record<string, unknown>) => JSON.stringify({
      type: "event_msg", payload: { type: "item_completed", turn_id: turnId, item },
    });
    const activeTurn = {
      id: turnId,
      status: "inProgress",
      items: [firstInput, firstMarker, { ...followUp, type: "userMessage" }],
    };
    await writeFile(path, [
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: turnId } }),
      completedItem({ ...firstInput, type: "UserMessage" }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message", id: "compaction-output", role: "assistant", phase: "final_answer",
          content: [{ type: "output_text", text: "Private context handoff" }],
          internal_chat_message_metadata_passthrough: { turn_id: turnId },
        },
      }),
      "",
    ].join("\n"));
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, {
        sourceTurns: [activeTurn], threadStatus: "active", threadPath: path,
      }) as never,
    });

    const writingSummary = await adapter.getSessionPaged("cx-paged", { view: "core" });
    expect(writingSummary.status).toBe("running");
    expect(writingSummary.messages.map(message => message.content)).toEqual(["q-live"]);

    const marker = completedItem({ ...firstMarker, type: "ContextCompaction" });
    await appendFile(path, [
      JSON.stringify({ type: "compacted", payload: { message: "Private context handoff" } }),
      marker,
      completedItem(followUp),
      marker,
      "",
    ].join("\n"));
    const compacted = await adapter.getSessionPaged("cx-paged", { view: "core" });
    expect(compacted.status).toBe("running");
    expect(compacted.messages.map(message => message.content)).toEqual([
      "q-live", JSON.stringify({ summary: "上下文已压缩" }), "继续",
    ]);
    expect(compacted.messages[1]).toMatchObject({
      name: "__compaction_checkpoint__", historyId: "context-compaction:compact-1",
      presentation: { executionTrace: { turnId, segmentIndex: 0 } },
    });
    const index = await adapter.getQueryIndex("cx-paged");
    expect(index?.entries.map(entry => entry.messageId)).toEqual([
      compacted.messages[0].historyId, compacted.messages[2].historyId,
    ]);

    await appendFile(path, `${completedItem({
      type: "AgentMessage", id: "answer-1", phase: "final_answer",
      content: [{ type: "Text", text: "真正的回复" }],
    })}\n`);
    const answered = await adapter.getSessionPaged("cx-paged", { view: "core" });
    expect(answered.status).toBe("idle");
    expect(answered.messages.at(-1)?.content).toBe("真正的回复");
    expect(requests.filter(request => request.params.itemsView === "full")).toHaveLength(0);
  });

  it("restores compactions among trace items when app-server omits them from history", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-compaction-trace-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "rollout.jsonl");
    const turnId = "live";
    const input = turn(turnId, 1).items[0];
    const compaction = (id: string) => ({ type: "ContextCompaction", id });
    const progress = (id: string) => ({
      type: "AgentMessage", id, phase: "commentary", content: [{ type: "Text", text: id }],
    });
    await writeFile(path, [compaction("pre"), { ...input, type: "UserMessage" }, progress("first"),
      compaction("one"), progress("second"), compaction("two"), progress("third")].map(item => JSON.stringify({
        type: "event_msg", payload: { type: "item_completed", turn_id: turnId, item },
      })).join("\n") + "\n");
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor([], {
        sourceTurns: [{ id: turnId, status: "inProgress", items: [input] }], threadStatus: "active", threadPath: path,
      }) as never,
    });

    const core = await adapter.getSessionPaged("cx-paged", { view: "core" });
    expect(core.messages[0].historyId).toBe("context-compaction:pre");
    expect(core.messages[0].presentation?.executionTrace).toBeUndefined();
    const trace = await adapter.getSessionPaged("cx-paged", { view: "trace", turnId, revision: core.history!.revision });
    expect(trace.messages.map(message => message.historyId)).toEqual([
      "codex-trace:live:agent:first", "context-compaction:one", "codex-trace:live:agent:second",
      "context-compaction:two", "codex-trace:live:agent:third",
    ]);
    expect(trace.messages.every(message => message.presentation?.executionTrace?.segmentIndex === 0)).toBe(true);
  });

  it("keeps the checkpoint between progress items when a goal continues without user input", async () => {
    const turnId = "continued";
    const directory = await mkdtemp(join(tmpdir(), "codex-goal-checkpoint-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "rollout.jsonl");
    const progress = (id: string) => ({
      type: "AgentMessage", id, phase: "commentary", content: [{ type: "Text", text: id }],
    });
    await writeFile(path, [progress("before"), { id: "middle", type: "ContextCompaction" }, progress("after")]
      .map(item => JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: turnId, item } }))
      .join("\n") + "\n");
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor([], {
        sourceTurns: [{ id: turnId, status: "inProgress", items: [] }], threadStatus: "active", threadPath: path,
      }) as never,
    });
    const core = await adapter.getSessionPaged("cx-paged", { view: "core", limit: 1 });
    expect(core.messages.map(message => message.historyId)).toEqual(["context-compaction:middle"]);
    expect(core.messages[0].presentation?.executionTrace).toMatchObject({ turnId, segmentIndex: 0 });
    const trace = await adapter.getSessionPaged("cx-paged", { view: "trace", turnId, revision: core.history!.revision });
    expect(trace.messages.map(message => message.historyId)).toEqual([
      "codex-trace:continued:agent:before", "context-compaction:middle", "codex-trace:continued:agent:after",
    ]);
    expect(trace.messages.every(message => message.presentation?.executionTrace?.turnId === turnId)).toBe(true);
  });

  it("keeps before-pages contiguous with the latest page", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor(requests) as never });
    const latest = await adapter.getSessionPaged("cx-paged", { limit: 2 });
    const older = await adapter.getSessionPaged("cx-paged", { before: latest.history!.nextCursor!, limit: 2 });

    expect(older.messages.map((m) => (typeof m.content === "string" ? m.content : ""))).toEqual(["q-t4", "", "out-t4", "s-t4"]);
    expect(older.history?.pageSize).toBe(2);
    expect(older.history).toMatchObject({ totalItems: 10, pageSize: 2, nextCursor: "history.v1.6", newerCursor: "history.v1.8" });
  });

  it("restores core image attachments without replaying images or changing history identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-core-images-"));
    temporaryDirectories.push(root);
    const pngPath = join(root, "image-1.png");
    const jpegPath = join(root, "image-2.jpg");
    const missingPath = join(root, "missing.png");
    const unsupportedPath = join(root, "unsupported.txt");
    const oversizedPath = join(root, "oversized.png");
    await writeFile(pngPath, "png-image");
    await writeFile(jpegPath, "jpeg-image");
    await writeFile(unsupportedPath, "not-an-image");
    await writeFile(oversizedPath, "");
    await filesystem.truncate(oversizedPath, 20 * 1024 * 1024 + 1);
    const requests: Array<{ method: string; params: any }> = [];
    const sourceTurn = turn("images", 1, true);
    sourceTurn.items[0].content = [
      { type: "text", text: "show images", text_elements: [] },
      { type: "localImage", path: pngPath },
      { type: "local_image", path: jpegPath },
      { type: "localImage", path: missingPath },
      { type: "localImage", path: unsupportedPath },
      { type: "localImage", path: oversizedPath },
    ] as any;
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, { sourceTurns: [sourceTurn] }) as never,
    });

    const core = await adapter.getSessionPaged("cx-paged", { limit: 2, view: "core" });
    expect(core.messages[0].presentation).toMatchObject({
      executionTrace: { turnId: "images" },
      attachments: [
        { type: "image", name: "image-1.png", dataUrl: `data:image/png;base64,${Buffer.from("png-image").toString("base64")}` },
        { type: "image", name: "image-2.jpg", dataUrl: `data:image/jpeg;base64,${Buffer.from("jpeg-image").toString("base64")}` },
        { type: "image", name: "missing.png", unavailable: true },
        { type: "image", name: "unsupported.txt", unavailable: true },
        { type: "image", name: "oversized.png", unavailable: true },
      ],
    });
    expect(core.messages[0].presentation?.attachments?.[0].unavailable).toBeUndefined();
    expect(core.messages[0].images).toBeUndefined();
    expect(JSON.stringify(core)).not.toContain(root);
    expect(requests.some((request) => request.params.itemsView === "full" || request.params.includeTurns === true)).toBe(false);

    await rm(pngPath);
    const refreshed = await adapter.getSessionPaged("cx-paged", { limit: 2, view: "core" });
    expect(refreshed.messages[0].presentation?.attachments?.[0]).toEqual({
      type: "image", name: "image-1.png", unavailable: true,
    });
    expect(refreshed.history?.revision).toBe(core.history?.revision);
    expect(refreshed.messages.map((message) => message.historyId)).toEqual(core.messages.map((message) => message.historyId));
  });

  it("restores completed generated images to their original replies from oversized rollout records", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-generated-images-"));
    temporaryDirectories.push(root);
    const generated = join(root, "generated_images", "cx-paged");
    await mkdir(generated, { recursive: true });
    const paths = [join(generated, "first.png"), join(generated, "second.png"), join(generated, "third.png")];
    const outside = join(root, "outside.png");
    await Promise.all([...paths, outside].map((path) => writeFile(path, "image")));
    const record = (turnId: string, path: string, status = "completed") => JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed", turn_id: turnId,
        item: {
          type: "Extension", kind: "image_gen.generation", status, id: path,
          result: "a".repeat(512 * 1024), savedPath: path,
        },
      },
    });
    const rollout = join(root, "rollout.jsonl");
    const second = record("with-text", paths[1]);
    await writeFile(rollout, [
      record("with-text", paths[0]),
      record("with-text", paths[0]),
      record("with-text", outside),
      second.slice(0, 300 * 1024),
    ].join("\n"));

    const requests: Array<{ method: string; params: any }> = [];
    const onlyImage = turn("only-image", 2);
    onlyImage.items.pop();
    const adapter = new CodexRuntimeAdapter({
      environment: { CODEX_HOME: root },
      client: pagingClientFor(requests, {
        sourceTurns: [turn("with-text", 1), onlyImage],
        threadPath: rollout,
      }) as never,
    });
    const query = { limit: 10, view: "core", imageView: "source" } as const;
    const partial = await adapter.getSessionPaged("cx-paged", query);
    expect(partial.messages[1].presentation?.attachments?.map(image => image.name)).toEqual(["first.png"]);

    await appendFile(rollout, [
      second.slice(300 * 1024),
      record("only-image", paths[2], "failed"),
      record("only-image", paths[2]),
      "",
    ].join("\n"));
    const detail = await adapter.getSessionPaged("cx-paged", query);
    const replies = detail.messages.filter((message) => message.role === "assistant");
    expect(replies.map((message) => message.content)).toEqual(["s-with-text", ""]);
    const canonicalDirectory = await realpath(generated);
    const expectedImage = (name: string) => ({
      type: "image", name, localImagePath: join(canonicalDirectory, name),
    });
    expect(replies.map((message) => message.presentation?.attachments)).toEqual([
      [expectedImage("first.png"), expectedImage("second.png")],
      [expectedImage("third.png")],
    ]);
    expect(detail.history?.totalItems).toBe(4);
    expect(requests.some((request) => request.params.itemsView === "full" || request.params.includeTurns === true)).toBe(false);
  });

  it("keeps a generated image before a later steering input in core and full history", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-steered-images-"));
    temporaryDirectories.push(root);
    const directory = join(root, "generated_images", "cx-paged");
    await mkdir(directory, { recursive: true });
    const before = join(directory, "before.png");
    const after = join(directory, "after.png");
    await Promise.all([before, after].map(path => writeFile(path, "image")));
    const source = turn("steered-images", 1);
    const steer = {
      type: "userMessage",
      id: "steer",
      content: [{ type: "text", text: "use the first option", text_elements: [] }],
    };
    source.items.splice(1, 0, steer);
    const record = (item: Record<string, unknown>) => JSON.stringify({
      type: "event_msg", payload: { type: "item_completed", turn_id: source.id, item },
    });
    const user = (item: Record<string, unknown>) => record({ ...item, type: "UserMessage" });
    const image = (path: string) => record({
      type: "Extension", kind: "image_gen.generation", id: basename(path), status: "completed", savedPath: path,
    });
    const rollout = join(root, "rollout.jsonl");
    await writeFile(rollout, [user(source.items[0]), image(before), user(steer), image(after), ""].join("\n"));
    const adapter = new CodexRuntimeAdapter({
      environment: { CODEX_HOME: root },
      client: pagingClientFor([], { sourceTurns: [source], threadPath: rollout }) as never,
    });
    const core = await adapter.getSessionPaged("cx-paged", { limit: 10, view: "core", imageView: "source" });
    const full = await adapter.getSessionPaged("cx-paged", { limit: 10 });
    for (const detail of [core, full]) {
      expect(detail.history?.totalItems).toBe(4);
      expect(detail.messages.map(message => [message.role, message.content, message.presentation?.attachments?.map(a => a.name)])).toEqual([
        ["user", "q-steered-images", undefined],
        ["assistant", "", ["before.png"]],
        ["user", "use the first option", undefined],
        ["assistant", "s-steered-images", ["after.png"]],
      ]);
      expect(detail.messages.every(message => message.historyId)).toBe(true);
    }
    expect(full.messages.map(message => message.historyId)).toEqual(core.messages.map(message => message.historyId));
  });

  it("returns native image sources for display without reading or withholding original image bodies", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-image-sources-"));
    temporaryDirectories.push(root);
    const path = join(root, "one.png");
    await writeFile(path, "original-image");
    const sourceTurn = turn("images", 1, true);
    sourceTurn.items[0].content!.push({ type: "localImage", path } as any);
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor(requests, { sourceTurns: [sourceTurn] }) as never,
      coreInlineImageBudgetBytes: 0 });
    const readImage = vi.spyOn(filesystem, "readFile");
    try {
      const core = await adapter.getSessionPaged("cx-paged", { limit: 1, view: "core", imageView: "source" });
      expect(core.messages[0].presentation?.attachments).toEqual([{ type: "image", name: "one.png", localImagePath: path }]);
      expect(readImage.mock.calls.some(([file]) => String(file) === path)).toBe(false);
      expect(JSON.stringify(core)).not.toContain(Buffer.from("original-image").toString("base64"));
      const legacy = await adapter.getSessionPaged("cx-paged", { limit: 1, view: "core" });
      expect(legacy.history?.revision).toBe(core.history?.revision);
      expect(legacy.messages.map(message => message.historyId)).toEqual(core.messages.map(message => message.historyId));
    } finally { readImage.mockRestore(); }
  });

  it("reads images only from turns in the selected core page", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-core-image-window-"));
    temporaryDirectories.push(root);
    const sourceTurns = [turn("t1", 1), turn("t2", 2), turn("t3", 3)];
    for (const sourceTurn of sourceTurns) {
      const path = join(root, `${sourceTurn.id}.png`);
      await writeFile(path, sourceTurn.id);
      sourceTurn.items[0].content!.push({ type: "localImage", path } as any);
    }
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor(requests, { sourceTurns }) as never });
    const readImage = vi.spyOn(filesystem, "readFile");
    try {
      const core = await adapter.getSessionPaged("cx-paged", { before: "history.v1.4", limit: 2, view: "core" });
      expect(core.messages.map((message) => message.content)).toEqual(["q-t2", "s-t2"]);
      expect(core.messages[0].presentation?.attachments?.[0].dataUrl).toBe(`data:image/png;base64,${Buffer.from("t2").toString("base64")}`);
      const imageReads = readImage.mock.calls.filter(([path]) => String(path).startsWith(root));
      expect(imageReads).toEqual([[join(root, "t2.png")]]);
      expect(requests.some((request) => request.params.itemsView === "full" || request.params.includeTurns === true)).toBe(false);
    } finally {
      readImage.mockRestore();
    }
  });

  it("inlines newest images within the byte budget and marks older ones as omitted", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-core-image-budget-"));
    temporaryDirectories.push(root);
    const newestPath = join(root, "newest.png");
    const olderPath = join(root, "older.png");
    await writeFile(newestPath, Buffer.alloc(1200, 1));
    await writeFile(olderPath, Buffer.alloc(900, 2));
    const sourceTurns = [turn("old", 1), turn("new", 2, true)];
    sourceTurns[0].items[0].content!.push({ type: "localImage", path: olderPath } as any);
    sourceTurns[1].items[0].content!.push({ type: "localImage", path: newestPath } as any);
    const requests: Array<{ method: string; params: any }> = [];

    // 预算 1.5KB 只够最新一张；更早的降级为 omitted 占位。
    const budgetAdapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, { sourceTurns }) as never,
      coreInlineImageBudgetBytes: 1500,
    });
    const budgeted = await budgetAdapter.getSessionPaged("cx-paged", { limit: 5, view: "core" });
    const byTurn = new Map(budgeted.messages.map((message) => [message.presentation?.executionTrace?.turnId, message]));
    expect(byTurn.get("new")?.presentation?.attachments?.[0]).toMatchObject({ name: "newest.png", dataUrl: expect.any(String) });
    expect(byTurn.get("new")?.presentation?.attachments?.[0].omitted).toBeUndefined();
    expect(byTurn.get("old")?.presentation?.attachments?.[0]).toEqual({ type: "image", name: "older.png", omitted: true });

    // 无图可内联时，允许最新一张突破总预算（单张上限内）以保证可见。
    const tinyBudgetAdapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, { sourceTurns }) as never,
      coreInlineImageBudgetBytes: 10,
    });
    const tiny = await tinyBudgetAdapter.getSessionPaged("cx-paged", { limit: 5, view: "core" });
    const tinyByTurn = new Map(tiny.messages.map((message) => [message.presentation?.executionTrace?.turnId, message]));
    expect(tinyByTurn.get("new")?.presentation?.attachments?.[0]).toMatchObject({ name: "newest.png", dataUrl: expect.any(String) });
    expect(tinyByTurn.get("old")?.presentation?.attachments?.[0]).toEqual({ type: "image", name: "older.png", omitted: true });
  });

  it("caches completed edits without an open view and projects them only on the owning thread and turn", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const client = pagingClientFor(requests);
    const adapter = new CodexRuntimeAdapter({ client: client as never });
    const params = { threadId: "cx-paged", turnId: "t4" };
    client.emit("turn/started", params);
    const patch = { type: "fileChange", id: "patch", status: "completed",
      changes: [{ path: "/repo/index.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-before\n+after" }] };
    client.emit("item/completed", { ...params, item: patch });
    client.emit("item/completed", { ...params, item: patch });
    client.emit("item/completed", { ...params, item: { ...patch, id: "rejected", status: "declined" } });
    client.emit("item/completed", { ...params, item: { ...patch, id: "next" } });
    client.emit("turn/completed", params);
    for (const id of ["cx-paged", "other-thread", "cx-paged"]) {
      const core = await adapter.getSessionPaged(id, { view: "core", limit: 10 });
      const edited = core.messages.flatMap(m => m.presentation?.executionTrace?.fileChanges ?? []);
      expect(edited.map(p => p.itemId)).toEqual(id === "cx-paged" ? ["patch", "next"] : []);
      if (edited.length) expect(edited[0].changes).toEqual([
        { path: "/repo/index.ts", kind: "update", lineStats: { added: 1, removed: 1 } },
      ]);
      expect(JSON.stringify(core)).not.toContain("+after");
    }
    expect(requests.some(r => r.params.itemsView === "full")).toBe(false);
  });

  it("serves a stored file index with core and uses the current revision for an explicit diff", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const directory = await mkdtemp(join(tmpdir(), "codex-file-index-"));
    try {
      const threadPath = join(directory, "rollout.jsonl");
      const diff = "@@ -1 +1 @@\n-a\n+updated";
      await writeFile(threadPath, [
        { type: "task_started" },
        { type: "item_completed", item: { type: "FileChange", status: "completed", id: "patch",
          changes: { "/repo/app": { type: "update", unified_diff: diff } } } },
        { type: "task_complete" },
      ].map(payload => JSON.stringify({ type: "event_msg", payload: { turn_id: "t5", ...payload } }) + "\n").join(""));
      const sourceTurns = [{ ...turns[4], items: [...turns[4].items, {
        id: "patch", type: "fileChange", status: "completed", changes: [{ kind: { type: "update" }, path: "/repo/app", diff }],
      }] }];
      const adapter = new CodexRuntimeAdapter({ client: pagingClientFor(requests, { sourceTurns, threadPath }) as never });
      const core = await adapter.getSessionPaged("cx-paged", { view: "core", limit: 1 });
      const trace = core.messages[0].presentation!.executionTrace!;
      expect(trace.fileChanges?.[0].changes[0]).toMatchObject({ path: "/repo/app", lineStats: { added: 1, removed: 1 } });
      expect(JSON.stringify(core)).not.toContain("+updated");
      expect(requests.some(r => r.params.itemsView === "full")).toBe(false);
      const result = await adapter.getSessionToolResult("cx-paged", {
        turnId: trace.turnId, revision: core.history!.revision!, itemId: trace.fileChanges![0].itemId,
      });
      expect(JSON.parse(result.content)[0].diff).toBe(diff);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("loads core without hydration, then exposes trace results through lazy locators", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor(requests) as never });
    const query = { before: "history.v1.8", limit: 2 };

    const core = await adapter.getSessionPaged("cx-paged", { ...query, view: "core" });
    expect(core.messages.map((message) => message.content)).toEqual(["q-t4", "s-t4"]);
    expect(core.messages[0].presentation?.executionTrace).toEqual({ turnId: "t4", segmentIndex: 0 });
    expect(requests.filter((request) => request.params.itemsView === "full")).toHaveLength(0);

    const trace = await adapter.getSessionPaged("cx-paged", {
      ...query,
      view: "trace",
      revision: core.history?.revision,
    });
    const toolMessage = trace.messages.find((message) => message.role === "tool");
    expect(toolMessage).toMatchObject({
      content: "",
      toolCallId: "call-t4",
      toolResultRef: {
        turnId: "t4",
        itemId: "call-t4",
        revision: core.history?.revision,
        byteSize: 6,
      },
    });
    expect(JSON.stringify(trace)).not.toContain("out-t4");

    await expect(adapter.getSessionToolResult("cx-paged", toolMessage!.toolResultRef!)).resolves.toMatchObject({
      itemId: "call-t4",
      content: "out-t4",
      byteSize: 6,
    });
  });

  it("fetches one full native turn for the latest trace and keeps earlier paging reachable", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const tail = turn("tail", 5, true);
    tail.items.splice(1, 0,
      { type: "agentMessage", id: "tail-commentary", text: "检查工作区", phase: "commentary" } as never,
      ...Array.from({ length: 12 }, (_, index) => ({
        type: "commandExecution", id: "tail-extra-" + index, command: "pwd", cwd: "/repo", aggregatedOutput: "result-" + index,
      })),
    );
    const sourceTurns = [...turns.slice(0, -1), tail];
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor(requests, { sourceTurns }) as never });
    const core = await adapter.getSessionPaged("cx-paged", { limit: 1, view: "core" });
    const latest = await adapter.getSessionPaged("cx-paged", { view: "trace", revision: core.history?.revision, turnId: "tail" });
    expect(latest.messages.flatMap(message => message.toolCalls ?? []).map(call => call.id))
      .toEqual([...Array.from({ length: 12 }, (_, index) => "tail-extra-" + index), "call-tail"]);
    expect(latest.messages.some(message => message.content === "检查工作区")).toBe(true);
    expect(core.messages.filter(message => message.role === "user").some(message => message.content === "q-tail")).toBe(true);
    expect(core.messages.some(message => message.content === "s-tail")).toBe(true);
    expect(core.history?.hasMore).toBe(true);
    const fullRequests = requests.filter(request => request.params.itemsView === "full");
    expect(fullRequests).toHaveLength(1);
    expect(fullRequests[0].params.limit).toBe(1);
    const earlier = await adapter.getSessionPaged("cx-paged", { view: "trace", revision: core.history?.revision, turnId: "t4" });
    expect(earlier.messages.flatMap(message => message.toolCalls ?? []).map(call => call.id)).toEqual(["call-t4"]);
    const olderCore = await adapter.getSessionPaged("cx-paged", { view: "core", limit: 1, before: core.history!.nextCursor! });
    expect(olderCore.messages.some(message => message.content === "q-t4")).toBe(true);
    expect(olderCore.messages.some(message => message.content === "s-t4")).toBe(true);
  });

  it("hydrates only the selected turn for an on-demand execution trace", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor(requests) as never });
    const core = await adapter.getSessionPaged("cx-paged", { limit: 10, view: "core" });

    const trace = await adapter.getSessionPaged("cx-paged", {
      view: "trace",
      revision: core.history?.revision,
      turnId: "t4",
    });

    expect(trace.messages.some((message) => message.role === "user")).toBe(false);
    expect(trace.messages.some((message) => message.content === "s-t4")).toBe(false);
    expect(trace.messages.find((message) => message.role === "tool")?.toolResultRef)
      .toMatchObject({ turnId: "t4", itemId: "call-t4" });
    // A legacy session without a rollout can reuse a manually read turn too.
    const reopened = await adapter.getSessionPaged("cx-paged", { limit: 10, view: "core" });
    const t4 = reopened.messages.find(message => message.presentation?.executionTrace?.turnId === "t4");
    expect(t4?.presentation?.executionTrace?.fileChanges).toEqual([]);
    expect(requests.filter((request) => request.params.itemsView === "full")).toHaveLength(1);
  });

  it("returns commentary in the trace without adding it to core pagination", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const directory = await mkdtemp(join(tmpdir(), "codex-commentary-history-"));
    temporaryDirectories.push(directory);
    const path = join(directory, "rollout.jsonl");
    const commentary = (id: string, text: string) => JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        id,
        role: "assistant",
        content: [{ type: "output_text", text }],
        phase: "commentary",
        internal_chat_message_metadata_passthrough: { turn_id: "phased" },
      },
    });
    await writeFile(path, `${commentary("commentary-phased", "正在读取项目")}\n`);
    const phasedTurn = turn("phased", 1) as any;
    phasedTurn.items = [
      phasedTurn.items[0],
      { type: "agentMessage", id: "commentary-phased", text: "正在读取项目" },
      { type: "commandExecution", id: "call-phased", command: "pwd", cwd: "/repo", aggregatedOutput: "/repo" },
      { type: "agentMessage", id: "answer-phased", text: "读取完成", phase: "final_answer" },
    ];
    const rolloutCommentaryReader = new CodexRolloutCommentaryReader();
    const commentaryRead = vi.spyOn(rolloutCommentaryReader, "read");
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, { sourceTurns: [phasedTurn], threadPath: path }) as never,
      rolloutCommentaryReader,
    });

    const core = await adapter.getSessionPaged("cx-paged", { limit: 10, view: "core" });
    expect(core.messages.map((message) => message.content)).toEqual(["q-phased", "读取完成"]);
    expect(core.history).toMatchObject({ totalItems: 2, pageSize: 2 });
    expect(commentaryRead).not.toHaveBeenCalled();

    await appendFile(path, `${commentary("commentary-phased-2", "正在读取项目和依赖")}\n`);
    const refreshedCore = await adapter.getSessionPaged("cx-paged", { limit: 10, view: "core" });
    expect(refreshedCore.history?.revision).toBe(core.history?.revision);
    expect(refreshedCore.history).toMatchObject({ totalItems: 2, pageSize: 2 });
    expect(commentaryRead).not.toHaveBeenCalled();

    const trace = await adapter.getSessionPaged("cx-paged", {
      view: "trace",
      revision: core.history?.revision,
      turnId: "phased",
    });
    expect(trace.messages.filter((message) => message.presentation?.agentMessagePhase === "commentary")
      .map((message) => message.content)).toEqual(["正在读取项目", "正在读取项目和依赖"]);
    expect(trace.messages.some((message) => message.content === "读取完成")).toBe(false);
    expect(commentaryRead).toHaveBeenCalledOnce();
  });

  it("rejects an unknown on-demand trace turn", async () => {
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor([]) as never });
    const core = await adapter.getSessionPaged("cx-paged", { limit: 2, view: "core" });

    await expect(adapter.getSessionPaged("cx-paged", {
      view: "trace",
      revision: core.history?.revision,
      turnId: "missing",
    })).rejects.toMatchObject({ code: "STALE_SESSION_ANCHOR" });
  });

  it("refreshes a cached running tail turn as its streamed text grows", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const liveTurns = [turn("live", 1)];
    liveTurns[0].status = "inProgress";
    (liveTurns[0].items.at(-1) as { text: string }).text = "partial";
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, { sourceTurns: liveTurns, threadStatus: "active" }) as never,
    });

    const firstCore = await adapter.getSessionPaged("cx-paged", { limit: 2, view: "core" });
    const firstTrace = await adapter.getSessionPaged("cx-paged", {
      limit: 2,
      view: "trace",
      revision: firstCore.history?.revision,
    });
    expect(firstTrace.messages.at(-1)?.content).toBe("partial");

    (liveTurns[0].items.at(-1) as { text: string }).text = "partial response keeps growing";
    const secondCore = await adapter.getSessionPaged("cx-paged", { limit: 2, view: "core" });
    const secondTrace = await adapter.getSessionPaged("cx-paged", {
      limit: 2,
      view: "trace",
      revision: secondCore.history?.revision,
    });

    expect(secondTrace.messages.at(-1)?.content).toBe("partial response keeps growing");
    expect(requests.filter((request) => request.params.itemsView === "full")).toHaveLength(2);
  });

  it("keeps visible running text when a later native snapshot temporarily contains only tools", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const liveTurns = [turn("live", 1)];
    liveTurns[0].status = "inProgress";
    (liveTurns[0].items.at(-1) as { text: string }).text = "visible progress";
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, { sourceTurns: liveTurns, threadStatus: "active" }) as never,
    });

    const firstCore = await adapter.getSessionPaged("cx-paged", { limit: 2, view: "core" });
    await adapter.getSessionPaged("cx-paged", {
      limit: 2,
      view: "trace",
      revision: firstCore.history?.revision,
    });
    liveTurns[0].items = [
      liveTurns[0].items[0],
      { type: "commandExecution", id: "call-live", command: "pwd", cwd: "/repo", aggregatedOutput: "/repo" },
    ];

    const secondCore = await adapter.getSessionPaged("cx-paged", { limit: 2, view: "core" });
    const secondTrace = await adapter.getSessionPaged("cx-paged", {
      limit: 2,
      view: "trace",
      revision: secondCore.history?.revision,
    });

    expect(secondTrace.messages.some((message) => message.content === "visible progress")).toBe(true);
    expect(secondTrace.messages.some((message) => message.toolCalls?.[0]?.id === "call-live")).toBe(true);
  });

  it("refreshes the tail once more after a running turn completes", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const liveTurns = [turn("live", 1)];
    let threadStatus = "active";
    liveTurns[0].status = "inProgress";
    (liveTurns[0].items.at(-1) as { text: string }).text = "partial";
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, {
        sourceTurns: liveTurns,
        getThreadStatus: () => threadStatus,
      }) as never,
    });

    const runningCore = await adapter.getSessionPaged("cx-paged", { limit: 2, view: "core" });
    await adapter.getSessionPaged("cx-paged", {
      limit: 2,
      view: "trace",
      revision: runningCore.history?.revision,
    });

    threadStatus = "idle";
    liveTurns[0].status = "completed";
    (liveTurns[0].items.at(-1) as { text: string }).text = "final answer";
    const completedCore = await adapter.getSessionPaged("cx-paged", { limit: 2, view: "core" });
    const completedTrace = await adapter.getSessionPaged("cx-paged", {
      limit: 2,
      view: "trace",
      revision: completedCore.history?.revision,
    });

    expect(completedTrace.messages.at(-1)?.content).toBe("final answer");
    expect(requests.filter((request) => request.params.itemsView === "full")).toHaveLength(2);
  });

  it("finishes a cached previous turn after the next queued turn has already started", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const liveTurns = [turn("previous", 1, true)];
    liveTurns[0].status = "inProgress";
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, { sourceTurns: liveTurns, threadStatus: "active" }) as never,
    });
    const initialCore = await adapter.getSessionPaged("cx-paged", { view: "core" });
    await adapter.getSessionPaged("cx-paged", {
      view: "trace", turnId: "previous", revision: initialCore.history?.revision,
    });

    liveTurns[0] = {
      ...liveTurns[0], status: "completed",
      items: [...liveTurns[0].items, {
        type: "commandExecution", id: "late-write", command: "write output", cwd: "/repo", aggregatedOutput: "saved",
      }],
    };
    liveTurns.push({ ...turn("next", 2), status: "inProgress" });
    const core = await adapter.getSessionPaged("cx-paged", { view: "core" });
    const query = { view: "trace" as const, turnId: "previous", revision: core.history?.revision };
    const trace = await adapter.getSessionPaged("cx-paged", query);
    expect(trace.messages.flatMap((message) => message.toolCalls ?? []).map((call) => call.id))
      .toEqual(["call-previous", "late-write"]);
    const fullReads = requests.filter(({ params }) => params.itemsView === "full").length;
    await adapter.getSessionPaged("cx-paged", query);
    expect(requests.filter(({ params }) => params.itemsView === "full")).toHaveLength(fullReads);
  });

  it("renders a summary notice with an empty question list as ordinary assistant content", async () => {
    const sourceTurns = [{
      ...turn("questions", 1),
      items: [
        turn("questions", 1).items[0],
        { type: "agentMessage", id: "async", text: "Check the image", phase: "final_answer", delivery: "async", questions: [] },
      ],
    }];
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor([], { sourceTurns }) as never });
    const core = await adapter.getSessionPaged("cx-paged", { view: "core" });
    expect(core.messages.map((message) => message.content)).toEqual(["q-questions", "Check the image"]);
    expect(core.messages[1].presentation).toEqual({ nativeMessageId: "codex-trace:questions:agent:async" });
    expect(core.history?.totalItems).toBe(2);
  });

  it("rejects trace and lazy-result reads from a stale revision", async () => {
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor([]) as never });

    await expect(adapter.getSessionPaged("cx-paged", {
      limit: 2,
      view: "trace",
      revision: "stale",
    })).rejects.toMatchObject({ code: "STALE_SESSION_ANCHOR" });
    await expect(adapter.getSessionToolResult("cx-paged", {
      turnId: "t4",
      itemId: "call-t4",
      revision: "stale",
    })).rejects.toMatchObject({ code: "STALE_SESSION_ANCHOR" });
  });

  it("serves anchors from the query index in the same ordinal space", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor(requests) as never });
    const index = await adapter.getQueryIndex("cx-paged");
    expect(index?.entries).toHaveLength(5);
    const target = index!.entries[3];

    const detail = await adapter.getSessionPaged("cx-paged", { anchor: target.pageToken, limit: 2 });
    expect(detail.history?.kind).toBe("anchored");
    expect(detail.history?.revision).toBe(index!.revision);
    expect(detail.messages.some((m) => m.content === "q-t4")).toBe(true);
  });

  it("navigates one complete core turn without hydrating unrelated history", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor(requests) as never });
    const index = await adapter.getQueryIndex("cx-paged");
    const page = await adapter.getSessionPaged("cx-paged", {
      anchor: index!.entries[2].pageToken, limit: 1, view: "core",
    });
    expect(page.messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual(["q-t3"]);
    expect(page.messages.some((message) => message.role === "assistant")).toBe(true);
    expect(page.history?.olderCursor).toBeTruthy();
    expect(page.history?.newerCursor).toBeTruthy();
    const older = await adapter.getSessionPaged("cx-paged", {
      before: page.history!.olderCursor!, limit: 1, view: "core",
    });
    const newer = await adapter.getSessionPaged("cx-paged", {
      after: page.history!.newerCursor!, limit: 1, view: "core",
    });
    expect(older.messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual(["q-t2"]);
    expect(newer.messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual(["q-t4"]);
    expect(requests.some(({ params }) => params.itemsView === "full" || params.includeTurns === true)).toBe(false);
  });

  it("degrades permanently when the protocol method is missing", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({ client: pagingClientFor(requests, { failTurnsList: true }) as never });
    await expect(adapter.getSessionPaged("cx-paged", { limit: 2 })).rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
    expect(await adapter.getQueryIndex("cx-paged")).toBeNull();
    const seen = requests.length;
    await expect(adapter.getSessionPaged("cx-paged", { limit: 2 })).rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });
    expect(requests.length).toBe(seen);
  });

  it("falls back only for the current request after a session-level paging error", async () => {
    const requests: Array<{ method: string; params: any }> = [];
    const adapter = new CodexRuntimeAdapter({
      client: pagingClientFor(requests, {
        turnsListErrors: [new RuntimeSessionError(
          "Invalid request (-32602): thread not loaded: unavailable-session",
          "NATIVE_PROTOCOL_ERROR",
        )],
      }) as never,
    });

    await expect(adapter.getSessionPaged("unavailable-session", { limit: 2, view: "core" }))
      .rejects.toMatchObject({ code: "OPERATION_NOT_SUPPORTED" });

    const detail = await adapter.getSessionPaged("cx-paged", { limit: 2, view: "core" });
    expect(detail.history).toMatchObject({ delivery: "core", pageSize: 2 });
    expect(requests.filter((request) => request.method === "thread/turns/list")).toHaveLength(2);
  });
});
