import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDatabase, SQLiteProjectStore, SQLiteSessionStore } from "@agent/core";
import { GET, POST } from "../app/api/personal-agent/route";
import { personalAgentTools } from "./personal-agent-tools";
import { todoServices } from "./todo/todo-service";
import { dispatchScheduledTodos } from "./todo/scheduled-todo-runner";
import {
  dispatchPersonalAgentJob, isPathInPersonalAgentProject, personalAgentJobs,
  savePersonalAgentProfile,
  settledPersonalAgentJob,
} from "./personal-agent";
import { personalAgentComputerEnabled, readPersonalAgentProfile, rememberPersonalAgentPreference } from "./personal-agent-store";

const fixtures = vi.hoisted(() => {
  return {
    dir: "",
    runtime: { create: vi.fn(), get: vi.fn(), health: vi.fn(), setPermissionMode: vi.fn(), enqueueMessage: vi.fn(), messageSnapshot: vi.fn() },
  };
});
vi.mock("./server-data-dir", () => ({ getServerBaseDir: () => fixtures.dir }));
vi.mock("./business-catalog", () => ({ businessCatalog: () => ({ call: async () => [{ name: "review" }] }) }));
vi.mock("./collaboration/visibility", () => ({ collaborationSessionIds: () => new Set(["runtime:codex:internal"]) }));
vi.mock("./native-runtime-service", () => ({
  getNativeRuntimeService: () => fixtures.runtime,
  isNativeSessionId: (id: string) => id.startsWith("runtime:"),
}));

const directories: string[] = [];
const profile = { name: "我的 Agent", instructions: "", memory: "", projectIds: ["refund"], skills: ["review"] };
const approved = { "content-type": "application/json", "x-agentroam-device-id": "test" };
const post = (body: unknown, headers: HeadersInit = approved) => POST(new Request("http://localhost/api/personal-agent", {
  method: "POST", headers, body: JSON.stringify(body),
}));
const get = (query = "") => GET(new Request("http://localhost/api/personal-agent" + query, { headers: approved }));

beforeEach(async () => {
  fixtures.dir = realpathSync(mkdtempSync(join(tmpdir(), "agentroam-personal-agent-")));
  directories.push(fixtures.dir);
  const project = join(fixtures.dir, "refund");
  mkdirSync(project);
  vi.stubEnv("AGENT_WEB_ROOTS", fixtures.dir);
  await new SQLiteProjectStore(fixtures.dir).create({ id: "refund", name: "Refund", description: project, created: "2026-11-30", updated: "2026-11-30" });
  vi.resetAllMocks();
  Reflect.deleteProperty(globalThis, "__todoServices");
});
afterEach(() => {
  vi.unstubAllEnvs();
  Reflect.deleteProperty(globalThis, "__todoServices");
});
afterAll(() => { for (const dir of directories) rmSync(dir, { recursive: true, force: true }); });

describe("personal agent", () => {
  it("opens one shared conversation across clients and requires pairing for writes", async () => {
    expect((await post({ action: "open" }, {})).status).toBe(403);
    expect((await post({ action: "open" }, { ...approved, "x-agentroam-device-id": "sdk" })).status).toBe(403);
    expect((await post({ action: "open" }, { ...approved, origin: "https://other.example" })).status).toBe(403);
    const [first, second] = await Promise.all([post({ action: "open" }), post({ action: "open" })]);
    expect(await first.json()).toMatchObject({ id: "personal-agent", agentType: "customer-agent" });
    expect(await second.json()).toMatchObject({ id: "personal-agent" });
    expect(await new SQLiteSessionStore(fixtures.dir).list()).toHaveLength(1);
  });

  it("checks callable Agent types and preserves memories written during a concurrent edit", async () => {
    const previous = readPersonalAgentProfile();
    expect((await post({ action: "configure", profile: { ...profile, agentTypes: ["customer-agent"] }, previous })).status).toBe(400);
    expect((await post({ action: "configure", profile, previous })).status).toBe(200);
    rememberPersonalAgentPreference("测试结论用中文");
    expect((await post({ action: "configure", profile: { ...profile, name: "助手" }, previous: profile })).status).toBe(409);
    const view = await GET(new Request("http://localhost/api/personal-agent", { headers: approved }));
    expect(await view.json()).toMatchObject({ profile: { memory: "测试结论用中文", projectIds: ["refund"] } });
  });

  it("persists and resets a raster avatar while preserving the existing Bot identity", async () => {
    const avatarDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jBr8AAAAASUVORK5CYII=";
    for (const invalid of ["https://example.invalid/avatar.png", avatarDataUrl.replace("image/png", "image/svg+xml"), "data:image/png;base64,aGVsbG8="]) {
      expect((await post({ action: "create-bot", profile: { ...profile, avatarDataUrl: invalid } })).status).toBe(400);
    }
    const created = await post({ action: "create-bot", profile: { ...profile, name: "自定义头像", avatarDataUrl } });
    expect(created.status).toBe(201);
    const { bot } = await created.json();
    expect(bot.avatarDataUrl).toBe(avatarDataUrl);
    expect((await (await get("?view=directory")).json()).bots).toEqual([
      expect.not.objectContaining({ avatarDataUrl: expect.any(String) }),
      expect.objectContaining({ id: bot.id, avatarDataUrl }),
    ]);
    const { profile: previous } = await (await get(`?botId=${bot.id}`)).json();
    expect(previous.avatarDataUrl).toBe(avatarDataUrl);
    const updated = await post({ action: "configure", botId: bot.id, previous, profile: { ...previous, avatarDataUrl: undefined } });
    expect(updated.status).toBe(200);
    const reloaded = await (await get(`?botId=${bot.id}`)).json();
    expect(reloaded.profile).not.toHaveProperty("avatarDataUrl");
    expect(reloaded.bot).toMatchObject({ id: bot.id, name: bot.name, mainSessionId: bot.mainSessionId });
    expect(reloaded.bot).not.toHaveProperty("avatarDataUrl");
  });

  it("preserves legacy computer settings and saves the new capabilities per Bot", async () => {
    const created = await post({ action: "create-bot", profile: { ...profile, projectIds: [], skills: ["computer-use"] } });
    expect(created.status).toBe(201);
    const { bot } = await created.json();
    const { profile: previous } = await (await get(`?botId=${bot.id}`)).json();
    expect(personalAgentComputerEnabled(previous)).toBe(true);
    expect((await post({
      action: "configure", botId: bot.id, previous,
      profile: { ...previous, computerEnabled: false, agentTypes: ["claude-code"], instructions: "先核对证据", memory: "仅输出重点" },
    })).status).toBe(200);
    const saved = readPersonalAgentProfile(bot.id);
    expect(saved).toMatchObject({ agentTypes: ["claude-code"], instructions: "先核对证据", memory: "仅输出重点", projectIds: [] });
    expect(personalAgentComputerEnabled(saved)).toBe(false);
    expect(readPersonalAgentProfile()).not.toHaveProperty("agentTypes");
  });

  it("migrates the old Bot's profile, transcript and receipts into its original chat", async () => {
    const db = getDatabase(fixtures.dir).db;
    db.exec(`CREATE TABLE personal_agent_profile (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE personal_agent_jobs (id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);`);
    const legacy = { ...profile, name: "项目管家", instructions: "汇报进展", memory: "优先汇报阻塞\n附验证记录" };
    const receipt = { id: "legacy-job", projectId: "refund", task: "旧任务", status: "completed", result: "已验收", updatedAt: 1 };
    db.prepare("INSERT INTO personal_agent_profile VALUES (1, ?)").run(JSON.stringify(legacy));
    db.prepare("INSERT INTO personal_agent_jobs VALUES (?, ?, 1)").run(receipt.id, JSON.stringify(receipt));
    const store = new SQLiteSessionStore(fixtures.dir);
    const timestamp = new Date().toISOString();
    await store.create({ id: "personal-agent", title: "项目管家", projectId: "", metadata: {}, status: "idle", messages: [], events: [], created: timestamp, updated: timestamp });
    const message = { role: "assistant" as const, content: "旧会话记录" };
    await store.addMessage("personal-agent", message);

    expect(await (await get("?view=directory")).json()).toMatchObject({ bots: [{ id: "personal-agent", name: "项目管家", mainSessionId: "personal-agent" }] });
    expect(await (await post({ action: "open" })).json()).toMatchObject({ id: "personal-agent", title: "项目管家" });
    expect(await (await get("?sessionId=personal-agent")).json()).toMatchObject({ profile: legacy, jobs: [receipt] });
    expect(readPersonalAgentProfile().memory).toBe(legacy.memory);
    expect(await store.list()).toHaveLength(1);
    expect((await store.get("personal-agent"))?.messages).toMatchObject([message]);
  });

  it("shares a Bot's profile across topics and isolates receipts by source chat", async () => {
    const [{ bot: reviewer }, { bot: planner }] = await Promise.all([
      post({ action: "create-bot", profile: { ...profile, name: "评审助手", instructions: "先审代码" } }).then(response => response.json()),
      post({ action: "create-bot", profile: { ...profile, name: "计划助手", instructions: "先列里程碑" } }).then(response => response.json()),
    ]);
    const { id: topic } = await (await post({ action: "new-conversation", botId: reviewer.id, title: "退款评审" })).json();
    expect(await (await post({ action: "open", botId: reviewer.id })).json()).toMatchObject({ id: reviewer.mainSessionId });
    expect((await post({ action: "open", botId: planner.id, sessionId: topic })).status).toBe(400);
    expect((await get(`?botId=${planner.id}&sessionId=${topic}`)).status).toBe(400);

    rememberPersonalAgentPreference("报告需要验收记录", reviewer.id, topic);
    fixtures.runtime.create.mockResolvedValue({ id: "runtime:codex:topic" });
    fixtures.runtime.enqueueMessage.mockResolvedValue({ started: true });
    fixtures.runtime.messageSnapshot.mockResolvedValue({ events: [{ event: { type: "done", finalText: "评审完成" } }] });
    const receipt = await dispatchPersonalAgentJob({ runId: "topic-turn", projectId: "refund", task: "检查退款变更", sourceSessionId: topic });

    expect(await (await get(`?sessionId=${topic}`)).json()).toMatchObject({
      profile: { name: "评审助手", instructions: "先审代码", memory: "报告需要验收记录" },
      conversations: [{ id: reviewer.mainSessionId, main: true }, { id: topic, title: "退款评审", main: false }],
      jobs: [{ id: receipt.id, status: "completed", result: "评审完成" }],
    });
    expect(await (await get(`?sessionId=${reviewer.mainSessionId}`)).json()).toMatchObject({ profile: { memory: "报告需要验收记录" }, jobs: [] });
    expect(await (await get(`?sessionId=${planner.mainSessionId}`)).json()).toMatchObject({ profile: { instructions: "先列里程碑", memory: "" }, jobs: [] });
  });

  it("queues once and reconciles the same execution if the first reply is lost", async () => {
    await savePersonalAgentProfile(profile, readPersonalAgentProfile());
    fixtures.runtime.create.mockResolvedValue({ id: "runtime:codex:child" });
    fixtures.runtime.enqueueMessage.mockRejectedValueOnce(new Error("connection lost after admission"));
    fixtures.runtime.messageSnapshot.mockResolvedValue({ events: [{ event: { type: "done", finalText: "预发验证成功" } }] });
    const input = { runId: "turn-1", projectId: "refund", task: "验证 Refund 预发" };
    const queued = await dispatchPersonalAgentJob(input);
    expect(queued.status).toBe("pending");
    expect(fixtures.runtime.setPermissionMode).toHaveBeenCalledWith("runtime:codex:child", "request-approval");

    const recovered = await dispatchPersonalAgentJob(input);
    expect(recovered).toMatchObject({ id: queued.id, status: "completed", result: "预发验证成功" });
    expect(fixtures.runtime.create).toHaveBeenCalledTimes(1);
    expect(fixtures.runtime.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(fixtures.runtime.messageSnapshot).toHaveBeenCalledWith("runtime:codex:child", queued.id);
    expect(await personalAgentJobs()).toEqual([recovered]);
  });

  it("rejects out-of-scope dispatch and excludes internal collaboration sessions", async () => {
    await expect(dispatchPersonalAgentJob({ runId: "turn-1", projectId: "unknown", task: "查询" })).rejects.toThrow("请选择现有项目");
    await savePersonalAgentProfile(profile, readPersonalAgentProfile());
    const job = await dispatchPersonalAgentJob({ runId: "turn-2", projectId: "refund", task: "查询", sessionId: "runtime:codex:internal" });
    expect(job.status).toBe("failed");
    expect(fixtures.runtime.enqueueMessage).not.toHaveBeenCalled();
    expect(isPathInPersonalAgentProject("/projects/refund", "/projects/refund/service")).toBe(true);
    expect(isPathInPersonalAgentProject("/projects/refund", "/projects/refund-other")).toBe(false);
  });

  it("dispatches without a preselected project and only to an Agent enabled for the Bot", async () => {
    const { bot } = await (await post({ action: "create-bot", profile: {
      ...profile, projectIds: [], agentTypes: ["codex", "claude-code"], computerEnabled: false,
    } })).json();
    fixtures.runtime.create.mockResolvedValue({ id: "runtime:claude-code:child" });
    fixtures.runtime.enqueueMessage.mockResolvedValue({ started: true });
    const ask = vi.fn().mockResolvedValueOnce({ answer: "Refund" }).mockResolvedValueOnce({ answer: "claude-code" });
    const dispatch = personalAgentTools("turn-choose", bot.mainSessionId, ask).find(tool => tool.name === "personal_agent_dispatch")!;
    const result = await dispatch.execute({ task: "核对项目" }, { sessionId: bot.mainSessionId, workingDirectory: fixtures.dir });
    expect(result.isError, result.content).not.toBe(true);
    expect(ask.mock.calls.map(([request]) => request.question)).toEqual(["发起 Agent 会话 · 选择项目", "发起 Agent 会话 · 选择 Agent"]);
    expect(fixtures.runtime.create).toHaveBeenCalledWith(expect.objectContaining({ agentType: "claude-code", projectId: "refund" }));
    expect(fixtures.runtime.setPermissionMode).toHaveBeenCalledWith("runtime:claude-code:child", "request-approval");
    await expect(dispatchPersonalAgentJob({
      runId: "denied", projectId: "refund", agentType: "opencode", task: "核对项目", sourceSessionId: bot.mainSessionId,
    })).rejects.toThrow("此 Bot 未启用该 Agent");
    expect(fixtures.runtime.enqueueMessage).toHaveBeenCalledTimes(1);
  });

  it("uses a real terminal event rather than partial output as a receipt", () => {
    expect(settledPersonalAgentJob([{ type: "text_chunk", text: "正在运行" }])).toBeUndefined();
    expect(settledPersonalAgentJob([{ type: "error", message: "模型离线" }])).toEqual({ status: "failed", result: "模型离线" });
    expect(settledPersonalAgentJob([{ type: "turn_aborted" }])).toEqual({ status: "cancelled" });
  });

  it.each([false, true])("dispatches a scheduled watch only while its Agent is enabled (revoked: %s)", async revoke => {
    const { bot } = await (await post({ action: "create-bot", profile })).json();
    const { id: topic } = await (await post({ action: "new-conversation", botId: bot.id, title: "定时跟进" })).json();
    const { db, scheduler, todos } = todoServices();
    db.prepare("INSERT INTO settings(key,value) VALUES('todo.serviceId',?)").run(JSON.stringify("test-service"));
    fixtures.runtime.health.mockResolvedValue([{ agentType: "codex", available: true }]);
    fixtures.runtime.get.mockResolvedValue({
      id: "runtime:codex:watched", cwd: join(fixtures.dir, "refund"), status: "active",
      messages: [{ role: "assistant", content: "最新进展" }],
    });
    fixtures.runtime.create.mockResolvedValue({ id: "runtime:codex:scheduled" });
    fixtures.runtime.messageSnapshot.mockResolvedValue({ events: [] });
    const at = Date.now() + 60000;
    const tool = personalAgentTools("turn-watch", topic).find(item => item.name === "personal_agent_schedule")!;
    const result = await tool.execute({
      projectId: "refund", sessionId: "runtime:codex:watched", title: "跟进进度", task: "汇报进度",
      timeZone: "Asia/Shanghai", at: new Date(at).toISOString(),
    }, { sessionId: topic, workingDirectory: fixtures.dir });
    expect(result.isError, result.content).not.toBe(true);
    const { task } = JSON.parse(result.content);
    expect(scheduler.tick(at).queued).toBe(1);
    expect(await personalAgentJobs(bot.id, topic)).toMatchObject([{ task: "定时 · 跟进进度", status: "queued" }]);
    expect(await personalAgentJobs(bot.id, bot.mainSessionId)).toEqual([]);
    if (revoke) {
      fixtures.runtime.messageSnapshot.mockRejectedValueOnce(new Error("broker offline after bind"));
      await dispatchScheduledTodos();
      expect(todos.get(task.id, task.ownerId).executions[0]).toMatchObject({ status: "queued", sessionId: "runtime:codex:scheduled" });
      await savePersonalAgentProfile({ ...profile, agentTypes: [] }, profile, bot.id);
    }
    await dispatchScheduledTodos();
    if (revoke) {
      expect(fixtures.runtime.enqueueMessage).not.toHaveBeenCalled();
      expect(todos.get(task.id, task.ownerId).executions[0]).toMatchObject({ status: "failed" });
    } else {
      const execution = todos.get(task.id, task.ownerId).executions[0];
      expect(execution.error).toBeUndefined();
      expect(fixtures.runtime.setPermissionMode).toHaveBeenCalledWith("runtime:codex:scheduled", "request-approval");
      expect(fixtures.runtime.enqueueMessage).toHaveBeenCalledWith("runtime:codex:scheduled", {
        sourceMessageId: expect.any(String), content: expect.stringContaining("最新进展"),
      });
    }
  });
});
