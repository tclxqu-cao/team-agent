import { describe, expect, it, vi } from "vitest";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import type { AgentRuntimeAdapter, SessionCompatibility, UnifiedSessionDetail } from "../../types.js";
import { RuntimeSessionError } from "../../types.js";
import {
  CodexSessionDiskCatalog,
  type CodexDiskSessionCatalogEntry,
  type CodexSessionCatalogFileSystem,
  type CodexSessionCatalogRepository,
} from "./codex-session-disk-catalog.js";
import { CodexSessionCompatibilityService } from "./codex-session-compatibility.js";
import { CodexRuntimeAdapter } from "../codex-runtime-adapter.js";
import { UnifiedSessionService } from "../../session/unified-session-service.js";
import * as nativeProcesses from "../../transport/native-processes.js";

const nativeId = "019f0000-0000-7000-8000-000000000101";

function entry(overrides: Partial<CodexDiskSessionCatalogEntry> = {}): CodexDiskSessionCatalogEntry {
  return {
    canonicalPath: "/sessions/legacy.jsonl",
    size: 100,
    mtimeNs: "1",
    nativeSessionId: nativeId,
    probeable: true,
    producerVersion: "0.122.0",
    cwd: "/repo",
    created: "2026-09-04T00:00:00.000Z",
    updated: "2026-09-04T00:00:00.000Z",
    formatKey: "meta-v1:test",
    compatibility: { status: "checking", producerVersion: "0.122.0", readerVersion: "0.153.0" },
    ...overrides,
  };
}

class SeedRepository implements CodexSessionCatalogRepository {
  constructor(public entries = [entry()]) {}
  load() { return this.entries; }
  replace(entries: readonly CodexDiskSessionCatalogEntry[]) { this.entries = [...entries]; }
  updateCompatibility(path: string, size: number, mtimeNs: string, compatibility: SessionCompatibility) {
    this.entries = this.entries.map((item) => item.canonicalPath === path && item.size === size && item.mtimeNs === mtimeNs
      ? { ...item, compatibility }
      : item);
  }
}

function detail(): UnifiedSessionDetail {
  return {
    id: "runtime:codex:test",
    agentType: "codex",
    nativeSessionId: nativeId,
    title: "Readable",
    cwd: "/repo",
    created: "2026-09-04T00:00:00.000Z",
    updated: "2026-09-04T00:00:00.000Z",
    status: "idle",
    occupancy: "available",
    sourceLabel: "Codex",
    canResume: true,
    canDelete: true,
    messages: [],
    events: [],
  };
}

function adapter(read: () => Promise<UnifiedSessionDetail>): AgentRuntimeAdapter {
  return {
    agentType: "codex",
    health: async () => ({ agentType: "codex", available: true, label: "Codex" }),
    discoverSessions: async () => [],
    getSession: vi.fn(read),
    create: async () => { throw new Error("unused"); },
    run: async function* () {},
    abort: async () => undefined,
    answerQuestion: async () => false,
  };
}

function catalog(repository: SeedRepository, fileSystem?: CodexSessionCatalogFileSystem) {
  return new CodexSessionDiskCatalog({
    sessionRoot: "/sessions",
    readerVersion: "0.153.0",
    repository,
    ...(fileSystem ? { fileSystem } : {}),
  });
}

it("opens compressed supplemental history read-only even when the app-server omits the thread", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-compressed-history-"));
  try {
    const canonicalPath = join(root, `rollout-2026-12-17T10-19-36-${nativeId}.jsonl.zst`);
    const rows = [
      { type: "response_item", payload: { type: "message", role: "user", content: "INJECTED" } },
      { type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "input_text", text: "去哪儿怎么分阶段赔付" }] } } },
      { type: "response_item", payload: { type: "message", role: "assistant", phase: "commentary", content: "PROGRESS" } },
      { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "按到店时点区分。" }] } },
    ];
    await writeFile(canonicalPath, zstdCompressSync(Buffer.from(rows.map(row => JSON.stringify(row)).join("\n"))));
    const primary = adapter(async () => { throw new Error("not available from app-server"); });
    const service = new CodexSessionCompatibilityService(primary, catalog(new SeedRepository([entry({ canonicalPath })])));
    const { messages: _messages, events: _events, ...summary } = detail();
    expect(service.supplement([summary])).toEqual([{ ...summary, readOnly: true, canResume: false, canDelete: false }]);
    await expect(service.readSupplemental(nativeId)).resolves.toMatchObject({ readOnly: true, messages: expect.any(Array) });
    expect(service.supplement([])).toEqual([expect.objectContaining({ nativeSessionId: nativeId, readOnly: true })]);
    expect(service.requiresLegacyHistory(nativeId)).toBe(true);
    await expect(service.readSupplemental(nativeId)).resolves.toMatchObject({
      readOnly: true, canResume: false, canDelete: false,
      messages: [
        { role: "user", content: "去哪儿怎么分阶段赔付" },
        { role: "assistant", content: "按到店时点区分。" },
      ],
    });
    expect(primary.getSession).not.toHaveBeenCalled();
    service.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function codexWithCatalog(
  ids: string[],
  verified = false,
  options: { platform?: NodeJS.Platform; sessionRoot?: string } = {},
) {
  const diskCatalog = catalog(new SeedRepository(ids.map(id => entry({
    nativeSessionId: id,
    canonicalPath: join(options.sessionRoot ?? "/sessions", `${id}.jsonl`),
    ...(verified ? { compatibility: { status: "direct" as const, readerVersion: "0.153.0" } } : {}),
  }))));
  vi.spyOn(diskCatalog, "start").mockImplementation(() => undefined);
  const thread = (id: string) => ({
    id, name: verified && id === nativeId ? null : id,
    preview: verified ? "评估".repeat(50_000) : "", cwd: "/repo", createdAt: 100, updatedAt: 100,
    path: null, status: { type: "idle" }, source: "cli", turns: [],
  });
  const request = vi.fn(async (method: string, params?: { threadId?: string; includeTurns?: boolean }) => {
    switch (method) {
      case "thread/list": return { data: [thread("primary")], nextCursor: null };
      case "thread/read": return { thread: thread(params!.threadId!) };
      case "thread/turns/list": return { data: ["latest", "older"].map(id => ({
        id, status: "completed", items: [
          { type: "userMessage", id: id + "-first", content: [{ type: "text", text: "原始提问" }] },
          { type: "userMessage", id: id + "-second", content: [{ type: "text", text: "中途补充" }] },
          { type: "agentMessage", id: id + "-answer", text: "完成", phase: "final_answer" },
        ],
      })), nextCursor: null };
      case "thread/start": return { thread: thread("created") };
      case "thread/fork": return { thread: thread("forked") };
      case "thread/name/set":
      case "thread/unsubscribe": return {};
      default: throw new Error(`Unexpected request: ${method}`);
    }
  });
  const client = {
    onNotification: vi.fn(),
    onExit: vi.fn(),
    setServerRequestHandler: vi.fn(),
    dispose: vi.fn(),
    request,
  } as never;
  const codex = new CodexRuntimeAdapter({
    client,
    discoveryClient: client,
    platform: options.platform ?? "win32",
    sessionRoot: options.sessionRoot,
    sessionCatalog: diskCatalog,
  });
  return { service: new UnifiedSessionService([codex], async () => []), request };
}

describe("Codex adapter catalog integration", () => {
  it("tracks the running and completed turns of open catalog-only sessions", async () => {
    const sessionRoot = await mkdtemp(join(tmpdir(), "codex-catalog-activity-"));
    const activePath = join(sessionRoot, `${nativeId}.jsonl`);
    const oldId = "019f0000-0000-7000-8000-000000000102";
    const oldPath = join(sessionRoot, `${oldId}.jsonl`);
    const primaryPath = join(sessionRoot, "primary.jsonl");
    const lifecycle = (type: string) => JSON.stringify({ type: "event_msg", payload: { type } }) + "\n";
    const openFiles = vi.spyOn(nativeProcesses, "listOpenSessionFiles")
      .mockResolvedValue(new Set([activePath, primaryPath]));
    const { service, request } = codexWithCatalog(["primary", nativeId, oldId], true, { platform: "darwin", sessionRoot });
    try {
      await Promise.all([activePath, oldPath, primaryPath].map(path => writeFile(path, lifecycle("task_started"))));
      const sessions = await service.list();
      expect(sessions.find(session => session.nativeSessionId === nativeId)).toMatchObject({
        status: "running", occupancy: "available", compatibility: { status: "direct" },
      });
      expect(sessions.find(session => session.nativeSessionId === oldId)?.status).toBe("idle");
      expect(sessions.find(session => session.nativeSessionId === "primary")?.status).toBe("idle");

      await appendFile(activePath, lifecycle("task_complete"));
      const refreshed = await service.refresh();
      expect(refreshed.find(session => session.nativeSessionId === nativeId)?.status).toBe("idle");
      expect(request.mock.calls.map(([method]) => method)).toEqual(["thread/list", "thread/list"]);
    } finally {
      openFiles.mockRestore();
      await service.dispose();
      await rm(sessionRoot, { recursive: true, force: true });
    }
  });

  it("uses the same native turn boundaries for verified disk sessions, older pages and the query index", async () => {
    const { service, request } = codexWithCatalog([nativeId], true);
    try {
      const sessions = await service.list();
      const id = sessions.find(session => session.nativeSessionId === nativeId)!.id;
      const latest = await service.get(id, { view: "core", limit: 1 });
      expect(latest.history?.delivery).toBe("core");
      expect(latest.title).toBe("评估".repeat(30));
      expect(latest.messages.map(row => row.content)).toEqual(["原始提问", "中途补充", "完成"]);
      expect(latest.messages.slice(0, 2).map(row => row.presentation?.executionTrace?.segmentIndex)).toEqual([0, 1]);
      const older = await service.get(id, { view: "core", before: latest.history!.nextCursor!, limit: 1 });
      expect(older.messages[0].presentation?.executionTrace?.turnId).toBe("older");
      expect(older.history?.hasMore).toBe(false);
      const index = await service.getQueryIndexNative(id);
      expect(index?.revision).toBe(latest.history?.revision);
      expect(index?.entries).toHaveLength(4);
      expect(request).not.toHaveBeenCalledWith("thread/read", expect.objectContaining({ includeTurns: true }));
    } finally {
      await service.dispose();
    }
  });

  it("discovers catalog-only sessions and uses one full-history read for their legacy history", async () => {
    const { service, request } = codexWithCatalog(["primary", nativeId]);
    try {
      const sessions = await service.list();
      expect(sessions.map(session => session.nativeSessionId).sort()).toEqual([nativeId, "primary"]);
      const legacy = sessions.find(session => session.nativeSessionId === nativeId)!;
      expect(legacy.compatibility?.status).toBe("checking");
      await expect(service.getPagedDetail(legacy.id, { limit: 20 })).resolves.toBeNull();
      await expect(service.getQueryIndexNative(legacy.id)).resolves.toBeNull();
      await expect(service.get(legacy.id, { limit: 20 })).resolves.toMatchObject({ nativeSessionId: nativeId });
      // Verification has now succeeded. An older-page cursor from this window
      // must still use the same ordinals as the initial compatibility read.
      await expect(service.getPagedDetail(legacy.id, { view: "core", before: "history.v1.3" })).resolves.toBeNull();
      await expect(service.getQueryIndexNative(legacy.id)).resolves.toBeNull();
      expect(request.mock.calls.filter(([method]) => method === "thread/read")).toEqual([
        ["thread/read", { threadId: nativeId, includeTurns: true }],
      ]);
    } finally {
      await service.dispose();
    }
  });

  it("keeps created and forked primary sessions out of the supplemental catalog even before native discovery", async () => {
    const { service } = codexWithCatalog(["created", "forked"]);
    try {
      const [primary] = await service.list();
      await service.create({ agentType: "codex", cwd: "/repo", title: "New" });
      await service.fork(primary!.id);
      expect((await service.list()).map(session => session.nativeSessionId)).toEqual(["primary"]);
    } finally {
      await service.dispose();
    }
  });
});

describe("CodexSessionCompatibilityService", () => {
  it("keeps primary rows unchanged and appends only missing disk IDs", () => {
    const repository = new SeedRepository();
    const runtime = adapter(async () => detail());
    const service = new CodexSessionCompatibilityService(runtime, catalog(repository));
    const primary = [{ ...detail(), messages: undefined, events: undefined } as never];

    expect(service.supplement(primary)).toEqual(primary);
    expect(runtime.getSession).not.toHaveBeenCalled();
  });

  it("does not forget primary IDs when a scoped query omits them", () => {
    const repository = new SeedRepository();
    const runtime = adapter(async () => detail());
    const service = new CodexSessionCompatibilityService(runtime, catalog(repository));
    const primary = [{ ...detail(), messages: undefined, events: undefined } as never];

    service.supplement(primary);

    expect(service.supplement([])).toEqual([]);
    expect(service.isSupplemental(nativeId)).toBe(false);
  });

  it("keeps a newly created primary session out of the catalog-only path", () => {
    const repository = new SeedRepository();
    const runtime = adapter(async () => detail());
    const service = new CodexSessionCompatibilityService(runtime, catalog(repository));

    service.registerPrimary(nativeId);

    expect(service.supplement([])).toEqual([]);
    expect(service.isSupplemental(nativeId)).toBe(false);
  });

  it("returns the existing adapter detail unchanged after a successful explicit probe", async () => {
    const repository = new SeedRepository();
    const expected = detail();
    const runtime = adapter(async () => expected);
    const service = new CodexSessionCompatibilityService(runtime, catalog(repository));
    expect(service.supplement([])).toHaveLength(1);

    await expect(service.readSupplemental(nativeId)).resolves.toBe(expected);
    expect(runtime.getSession).toHaveBeenCalledWith(nativeId);
    expect(repository.entries[0].compatibility.status).toBe("direct");
  });

  it("fails closed with producer and reader versions when the unchanged reader rejects the session", async () => {
    const repository = new SeedRepository();
    const runtime = adapter(async () => { throw new RuntimeSessionError("bad shape", "NATIVE_PROTOCOL_ERROR"); });
    const service = new CodexSessionCompatibilityService(runtime, catalog(repository));
    service.supplement([]);

    await expect(service.readSupplemental(nativeId)).rejects.toMatchObject({
      code: "CODEX_SESSION_VERSION_INCOMPATIBLE",
      message: "该会话由 Codex 0.122.0 创建，当前 Codex 0.153.0 无法读取",
    });
    expect(repository.entries[0].compatibility).toMatchObject({
      status: "incompatible",
      reasonCode: "CODEX_SESSION_DIRECT_READ_FAILED",
    });
  });

  it("reports missing history separately from a reader version mismatch", async () => {
    const repository = new SeedRepository();
    const runtime = adapter(async () => {
      throw new RuntimeSessionError(
        `invalid paginated history lineage for ${nativeId}: missing source rollout`,
        "NATIVE_PROTOCOL_ERROR",
      );
    });
    const service = new CodexSessionCompatibilityService(runtime, catalog(repository));
    service.supplement([]);

    await expect(service.readSupplemental(nativeId)).rejects.toThrow("Codex 会话缺少原始历史文件");
    expect(repository.entries[0].compatibility.reason).toContain("恢复该文件");
  });

  it("never sends an unvalidated catalog-only ID to the adapter", async () => {
    const repository = new SeedRepository([entry({
      nativeSessionId: "catalog:diagnostic",
      probeable: false,
      compatibility: {
        status: "incompatible",
        readerVersion: "0.153.0",
        reasonCode: "CODEX_SESSION_SCHEMA_UNKNOWN",
        reason: "无法恢复可验证的 Codex 会话 ID",
      },
    })]);
    const runtime = adapter(async () => detail());
    const service = new CodexSessionCompatibilityService(runtime, catalog(repository));
    service.supplement([]);

    await expect(service.readSupplemental("catalog:diagnostic")).rejects.toMatchObject({
      code: "CODEX_SESSION_VERSION_INCOMPATIBLE",
    });
    expect(runtime.getSession).not.toHaveBeenCalled();
  });

  it("returns primary results without awaiting a stalled background scan", () => {
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    const fileSystem: CodexSessionCatalogFileSystem = {
      listFiles: async () => { await stalled; return []; },
      realpath: async (path) => path,
      stat: async () => ({ isFile: () => true, size: 0, mtimeNs: "0" }),
      readMetadata: async () => ({ text: "", bytesRead: 0, complete: true }),
      watch: () => null,
    };
    const service = new CodexSessionCompatibilityService(
      adapter(async () => detail()),
      catalog(new SeedRepository([]), fileSystem),
    );

    service.start();
    expect(service.supplement([])).toEqual([]);
    release();
    service.dispose();
  });

  it("automatically validates a checking entry discovered after startup", async () => {
    const repository = new SeedRepository([]);
    let files: string[] = [];
    let fileSize = 100;
    const runtime = adapter(async () => detail());
    const fileSystem: CodexSessionCatalogFileSystem = {
      listFiles: async () => files,
      realpath: async (path) => path,
      stat: async () => ({ isFile: () => true, size: fileSize, mtimeNs: String(fileSize) }),
      readMetadata: async () => ({
        text: JSON.stringify({ type: "session_meta", payload: {
          id: nativeId,
          timestamp: "2026-09-04T00:00:00.000Z",
          cwd: "/repo",
          cli_version: "0.153.0",
        } }),
        bytesRead: 100,
        complete: true,
      }),
      watch: () => null,
    };
    const diskCatalog = catalog(repository, fileSystem);
    const changed = vi.fn();
    const service = new CodexSessionCompatibilityService(runtime, diskCatalog, changed);

    await diskCatalog.reconcile();
    files = ["/sessions/new.jsonl"];
    fileSize = 101;
    await diskCatalog.reconcile();
    await vi.waitFor(() => expect(repository.entries[0]?.compatibility.status).toBe("direct"));

    expect(runtime.getSession).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  it("keeps transiently unavailable incremental sessions checking", async () => {
    const repository = new SeedRepository([]);
    let files: string[] = [];
    const runtime = adapter(async () => {
      throw new RuntimeSessionError("starting", "SESSION_NOT_FOUND");
    });
    const fileSystem: CodexSessionCatalogFileSystem = {
      listFiles: async () => files,
      realpath: async (path) => path,
      stat: async () => ({ isFile: () => true, size: 101, mtimeNs: "101" }),
      readMetadata: async () => ({
        text: JSON.stringify({ type: "session_meta", payload: {
          id: nativeId,
          timestamp: "2026-09-04T00:00:00.000Z",
          cwd: "/repo",
          cli_version: "0.153.0",
        } }),
        bytesRead: 100,
        complete: true,
      }),
      watch: () => null,
    };
    const diskCatalog = catalog(repository, fileSystem);
    const changed = vi.fn();
    const service = new CodexSessionCompatibilityService(runtime, diskCatalog, changed);

    await diskCatalog.reconcile();
    files = ["/sessions/new.jsonl"];
    await diskCatalog.reconcile();
    await vi.waitFor(() => expect(runtime.getSession).toHaveBeenCalledTimes(1));

    expect(repository.entries[0]?.compatibility.status).toBe("checking");
    expect(changed).not.toHaveBeenCalled();
    service.dispose();
  });
});
