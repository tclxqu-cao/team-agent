import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDatabase, SQLiteProjectStore, SQLiteSessionStore, sessionHistoryMessageId } from "@agent/core";
import { GET, POST } from "../../app/api/personal-agent/route";
import { POST as callSessionMcp } from "../../app/api/internal/todo-mcp/route";
import { callBotSessionTool, customerBotSessionTools } from "./bot-session-tools";
import { issueTodoCredential } from "../todo/todo-mcp-credentials";
import { forkCustomerSession } from "../sessions/session-fork-service";
import { executeCloudNodeCommand } from "../cloud-node-operations";
import { personalAgentTools } from "./personal-agent-tools";
import { todoServices } from "../todo/todo-service";
import { readTodoCalendar } from "../calendar/todo-reminder-source";
import { dispatchScheduledTodos } from "../todo/scheduled-todo-runner";
import {
  dispatchPersonalAgentJob, isPathInPersonalAgentProject, personalAgentJobs,
  personalAgentProjects, savePersonalAgentProfile,
  settledPersonalAgentJob,
} from "./personal-agent";
import { needsPersonalAgentDevice } from "./personal-agent-access";
import { personalAgentMainPreviews, personalAgentComputerEnabled, readPersonalAgentProfile, rememberPersonalAgentPreference } from "./personal-agent-store";

const fixtures = vi.hoisted(() => {
  return {
    dir: "",
    isSessionRunning: vi.fn(),
    activeRunId: vi.fn(),
    abort: vi.fn(),
    pendingQuestions: new Set<string>(),
    start: vi.fn(),
    runtime: { create: vi.fn(), get: vi.fn(), health: vi.fn(), listWorkspaces: vi.fn(), setPermissionMode: vi.fn(), enqueueMessage: vi.fn(), messageSnapshot: vi.fn() },
  };
});
vi.mock("../host/server-data-dir", () => ({ getServerBaseDir: () => fixtures.dir }));
vi.mock("../../app/api/agent-host", () => ({ agentHost: { isSessionRunning: fixtures.isSessionRunning, startRun: fixtures.start,
  activeRunId: fixtures.activeRunId, abort: fixtures.abort, pendingQuestionIds: () => fixtures.pendingQuestions } }));
vi.mock("../web-auth/anonymous", () => ({ anonymousPrincipal: () => ({ userId: "owner" }) }));
vi.mock("../settings/business-catalog", () => ({ businessCatalog: () => ({ call: async () => [{ name: "review" }] }) }));
vi.mock("../collaboration/visibility", () => ({ collaborationSessionIds: () => new Set(["runtime:codex:internal"]) }));
vi.mock("../native-runtime/native-runtime-service", () => ({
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
  fixtures.pendingQuestions.clear();
  fixtures.runtime.listWorkspaces.mockResolvedValue({ data: [], nextCursor: null, watermark: null });
  Reflect.deleteProperty(globalThis, "__todoServices");
});
afterEach(() => {
  vi.unstubAllEnvs();
  Reflect.deleteProperty(globalThis, "__todoServices");
});
afterAll(() => { for (const dir of directories) rmSync(dir, { recursive: true, force: true }); });

describe("Bot schedules", () => {
  const create = { action: "create", title: "日报", task: "生成日报", cron: "0 8 * * *", timeZone: "Asia/Shanghai", requestId: "once" };
  const call = (sessionId: string, input: object) => callBotSessionTool("bot_schedule", input, sessionId);
  async function setup() {
    const { bot } = await (await post({ action: "create-bot", profile: { ...profile, delegationEnabled: false, agentTypes: [] } })).json();
    const { id } = await (await post({ action: "new-conversation", botId: bot.id, title: "每日更新" })).json();
    const { taskId, expectedVersion } = await call(id, create) as { taskId: string; expectedVersion: number };
    return { bot, id, taskId, expectedVersion, ...todoServices() };
  }
  it("explains a missing schedule requestId and accepts an idempotent correction", async () => {
    const { id, taskId, expectedVersion, todos } = await setup();
    const schedule = customerBotSessionTools(id).find(tool => tool.name === "bot_schedule")!;
    const context = { sessionId: id, workingDirectory: fixtures.dir };
    const update = { action: "update", taskId, expectedVersion, task: "修改日报" };
    const rejected = await schedule.execute(update, context);
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toContain("requestId");
    expect(rejected.content).toContain("Required");
    expect(rejected.content).not.toContain(update.task);
    expect(todos.get(taskId, "owner").task.version).toBe(expectedVersion);

    const corrected = { ...update, requestId: "edit" };
    const result = await schedule.execute(corrected, context);
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content)).toMatchObject({ taskId, task: update.task });
    expect(await schedule.execute(corrected, context)).toEqual(result);
  });

  it.each(["taskId", "sessionId"])("rejects %s on report and accepts the correction only in a bound run", async field => {
    const { id, taskId, todos, scheduler, executions } = await setup();
    const schedule = customerBotSessionTools(id).find(tool => tool.name === "bot_schedule")!;
    const context = { sessionId: id, workingDirectory: fixtures.dir };
    const report = { action: "report", outcome: "succeeded", summary: "private summary" };
    const denied = await schedule.execute(report, context);
    expect(denied.isError).toBe(true);
    expect(JSON.parse(denied.content).code).toBe("TOOL_POLICY_DENIED");

    scheduler.tick(todos.get(taskId, "owner").schedule!.nextFireAt!);
    const runId = "scheduled-run";
    executions.bind("owner", executions.pending()[0].id, id, runId);
    const store = new SQLiteSessionStore(fixtures.dir);
    const session = await store.get(id);
    await store.update(id, { metadata: { ...session!.metadata,
      customerAgentActiveRun: { runId, eventStart: 0, startedAt: new Date().toISOString() },
    } });
    const rejected = await schedule.execute({ ...report, [field]: "private identifier" }, context);
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toContain("允许的字段：action, outcome, summary, requestId");
    expect(rejected.content).not.toContain(field);
    expect(rejected.content).not.toContain("private");
    expect(executions.pending()[0].report).toBeUndefined();

    const accepted = await schedule.execute(report, context);
    expect(accepted.isError).not.toBe(true);
    expect(JSON.parse(accepted.content)).toEqual({ taskId, outcome: report.outcome });
    expect(executions.pending()[0]).toMatchObject({ status: "running", summary: report.summary });
  });

  it("derives feedback for other schedule actions and invalid values from their schemas", async () => {
    const { id, taskId } = await setup();
    const schedule = customerBotSessionTools(id).find(tool => tool.name === "bot_schedule")!;
    const context = { sessionId: id, workingDirectory: fixtures.dir };
    const result = await schedule.execute({
      action: "pause", taskId, requestId: "", expectedVersion: "private version", "private field": true,
    }, context);
    expect(result.isError).toBe(true);
    expect(result.content).toContain("允许的字段：action, taskId, expectedVersion, requestId");
    expect(result.content).toContain("requestId: String must contain at least 1 character");
    expect(result.content).toContain("expectedVersion: Expected number");
    expect(result.content).not.toContain("private");

    const report = await schedule.execute({ action: "report", outcome: "private outcome", summary: "" }, context);
    expect(report.isError).toBe(true);
    expect(report.content).toContain("outcome: 允许的值：succeeded, failed");
    expect(report.content).toContain("summary: String must contain at least 1 character");
    expect(report.content).not.toContain("private");
  });

  it("scopes CRUD to one Bot across conversations and prevents ordinary agents changing the execution", async () => {
    const { bot, id, taskId, expectedVersion, todos } = await setup();
    expect(await call(id, create)).toMatchObject({ taskId, expectedVersion });
    const other = await setup();
    expect(await call(other.id, { action: "list" })).toMatchObject({ tasks: [{ taskId: other.taskId }] });
    await expect(call(other.id, { action: "get", taskId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(call("runtime:codex:ordinary", create)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(() => todos.execute({ type: "cancel", taskId, expectedVersion },
      { ownerId: "owner", requestId: "forged", sourceSessionRef: id })).toThrow("所属 Bot");
    const { id: main } = await (await post({ action: "open", botId: bot.id })).json();
    const change = { action: "update", taskId, expectedVersion, requestId: "edit", task: "汇总项目", cron: "0 9 * * 1" };
    await expect(call(main, { ...change, cron: "bad" })).rejects.toThrow();
    expect(todos.get(taskId, "owner").task).toMatchObject({ version: expectedVersion, description: "生成日报" });
    const updated = await call(main, change);
    expect(await call(main, change)).toEqual(updated);
    expect(updated).toMatchObject({ sessionId: id, task: "汇总项目", cron: "0 9 * * 1", enabled: true });
    const time = todos.get(taskId, "owner").schedule!.nextFireAt!;
    expect(readTodoCalendar({ nowMs: Date.now(), fromMs: time - 1000, toMs: time + 1000 }, fixtures.dir, "owner"))
      .toContainEqual(expect.objectContaining({ taskId, executionBotId: bot.id, executionBotName: profile.name,
        executionAgentType: "customer-agent", at: time }));
    const control = (action: string, version: number) => call(main, { action, taskId, expectedVersion: version, requestId: action });
    await expect(control("pause", expectedVersion)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    let version = todos.get(taskId, "owner").task.version;
    expect(await control("pause", version++)).toMatchObject({ enabled: false, nextFireAt: null });
    expect(await control("resume", version++)).toMatchObject({ enabled: true, nextFireAt: expect.any(String) });
    expect(await control("delete", version)).toMatchObject({ enabled: false, status: "cancelled" });
    expect(await call(id, { action: "list" })).toEqual({ tasks: [] });
    expect(todos.get(other.taskId, "owner").schedule?.enabled).toBe(true);
  });

  it("keeps the actual Bot and engine on prior runs when its name and engine change", async () => {
    const { bot, taskId, todos, scheduler } = await setup();
    const current = () => todos.get(taskId, "owner");
    const before = readPersonalAgentProfile(bot.id);
    expect(await savePersonalAgentProfile({ ...before, name: "小管家", conversationEngine: "codex" }, before, bot.id)).toBe(true);
    const at = current().schedule!.nextFireAt!;
    scheduler.tick(at);
    fixtures.start.mockReturnValue({ completion: Promise.resolve() });
    await dispatchScheduledTodos();
    const previous = readPersonalAgentProfile(bot.id);
    expect(await savePersonalAgentProfile({ ...previous, name: "新管家", conversationEngine: "opencode" }, previous, bot.id)).toBe(true);
    const next = current().schedule!.nextFireAt!;
    const rows = readTodoCalendar({ fromMs: at - 1, nowMs: at, toMs: next + 1 }, fixtures.dir, "owner");
    expect(rows.find(e => e.kind === "run")).toMatchObject({ at, executionBotId: bot.id,
      executionBotName: "小管家", executionAgentType: "codex" });
    expect(rows.find(e => e.kind === "cron")).toMatchObject({ at: next, executionBotId: bot.id,
      executionBotName: "新管家", executionAgentType: "opencode" });
  });

  it("waits behind a busy conversation, follows approvals and never retries an interrupted bound run", async () => {
    const { taskId, id, todos, scheduler } = await setup();
    const detail = () => todos.get(taskId, "owner");
    const when = detail().schedule!.nextFireAt!;
    scheduler.tick(when);
    fixtures.activeRunId.mockReturnValue("user-turn");
    await dispatchScheduledTodos();
    expect(fixtures.start).not.toHaveBeenCalled();
    expect(detail().executions[0].status).toBe("queued");
    fixtures.activeRunId.mockReturnValue(undefined);
    fixtures.start.mockReturnValue({ completion: Promise.resolve() });
    await dispatchScheduledTodos();
    const occurrence = detail().executions[0];
    expect(occurrence).toMatchObject({ sessionId: id, status: "running" });
    fixtures.activeRunId.mockReturnValue(occurrence.runId);
    fixtures.pendingQuestions.add("approval");
    await dispatchScheduledTodos();
    expect(detail().executions[0].status).toBe("waiting_for_human");
    fixtures.activeRunId.mockReturnValue(undefined);
    await dispatchScheduledTodos();
    await dispatchScheduledTodos();
    expect(detail().executions[0].status).toBe("failed");
    expect(detail().task.activeExecutionId).toBeUndefined();
    expect(detail().schedule?.nextFireAt).toBeGreaterThan(when);
    expect(fixtures.start).toHaveBeenCalledTimes(1);
    expect(fixtures.runtime.create).not.toHaveBeenCalled();
  });

  it.each(["delete-conversation", "delete-bot"])("cancels schedules on %s without aborting a new user turn", async action => {
    const { bot, id, taskId, todos, scheduler } = await setup();
    scheduler.tick(todos.get(taskId, "owner").schedule!.nextFireAt!);
    fixtures.start.mockReturnValue({ completion: Promise.resolve() });
    await dispatchScheduledTodos();
    fixtures.activeRunId.mockReturnValue("unrelated");
    expect((await post({ action, botId: bot.id, sessionId: id })).ok).toBe(true);
    await dispatchScheduledTodos();
    expect(todos.get(taskId, "owner")).toMatchObject({ task: { status: "cancelled" },
      schedule: { enabled: false }, executions: [{ status: "cancelled" }] });
    expect(fixtures.abort).not.toHaveBeenCalled();
  });
});

describe("personal agent", () => {
  it("shares the same scoped Bot management between CA, native MCP, and the My Bots API", async () => {
    const source = "runtime:opencode:source";
    const old = readPersonalAgentProfile();
    const defaultBotId = "personal-agent";
    const create = { requestId: "create-report", name: "日报 Bot", instructions: "整理日报" };
    await expect(callBotSessionTool("bot_create", create, source)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await post({ action: "configure", botId: defaultBotId, previous: old,
      profile: { ...old, allowAgentBotCreation: true } })).status).toBe(200);

    const db = getDatabase(fixtures.dir).db;
    db.prepare("INSERT INTO settings(key,value) VALUES (?, ?)").run("todo.serviceId", JSON.stringify("fixture"));
    const nativeCall = async (scope: "manage" | "execution", operation: string, args: unknown, ownerId = "owner") => {
      const cred = issueTodoCredential({ ownerId, scope, sessionId: source });
      const { token } = JSON.parse(readFileSync(cred.path, "utf8"));
      return callSessionMcp(new Request("http://localhost/api/internal/todo-mcp", {
        method: "POST", headers: { "content-type": "application/json", "x-agentroam-service-id": "fixture", "x-agentroam-todo-credential": token },
        body: JSON.stringify({ operation, args }),
      }));
    };
    expect((await nativeCall("execution", "bot_tool", { name: "bot_create", input: create })).status).toBe(403);
    expect((await nativeCall("manage", "bot_tool", { name: "bot_list", input: {} }, "another-owner")).status).toBe(403);
    const invalid = await nativeCall("manage", "bot_tool", { name: "bot_create", input: { name: "" } });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      code: "INVALID_ARGUMENT", error: expect.stringContaining("requestId: Required"),
    });
    const created = await nativeCall("manage", "bot_tool", { name: "bot_create", input: create });
    expect(created.status).toBe(200);
    const bot = await created.json();
    expect(bot).toMatchObject({ name: "日报 Bot", canManage: true, canDelegate: false });
    expect(await callBotSessionTool("bot_create", create, source)).toEqual(bot);
    expect((await (await get("?view=directory")).json()).bots.map((item: { id: string }) => item.id)).toEqual([defaultBotId, bot.botId]);
    const update = customerBotSessionTools("regular-ca").find(tool => tool.name === "bot_update")!;
    const change = { botId: bot.botId, version: bot.version, name: "日报助手" };
    const invalidUpdate = await update.execute({ ...change, "private key": true }, { sessionId: "regular-ca", workingDirectory: fixtures.dir });
    expect(invalidUpdate.isError).toBe(true);
    expect(invalidUpdate.content).toContain("允许的字段：botId, version, name, instructions");
    expect(invalidUpdate.content).not.toContain("private key");
    const result = await update.execute(change, { sessionId: "regular-ca", workingDirectory: fixtures.dir });
    expect(result.isError).not.toBe(true);
    const updated = JSON.parse(result.content);
    expect(updated.name).toBe("日报助手");
    const stale = await update.execute(change, { sessionId: "regular-ca", workingDirectory: fixtures.dir });
    expect(stale).toMatchObject({ isError: true, content: "Bot 已更新，请重新读取后再操作" });
    await expect(callBotSessionTool("bot_delete", { botId: bot.botId, version: bot.version }, source)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await expect(callBotSessionTool("bot_delete", { botId: bot.botId, version: updated.version }, source)).resolves.toMatchObject({ deleted: true });
    expect((await (await get("?view=directory")).json()).bots.map((item: { id: string }) => item.id)).toEqual([defaultBotId]);
  });

  it("dispatches to opted-in Bots once and limits result reads to the sending session", async () => {
    const { bot } = await (await post({ action: "create-bot", profile })).json();
    const source = "runtime:codex:source";
    const input = { botId: bot.id, requestId: "dispatch-once", task: "整理日报" };
    await expect(callBotSessionTool("bot_delegate", input, source)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const delegate = customerBotSessionTools("regular-ca").find(tool => tool.name === "bot_delegate")!;
    const denied = await delegate.execute(input, { sessionId: "regular-ca", workingDirectory: fixtures.dir });
    expect(denied.isError).toBe(true);
    expect(JSON.parse(denied.content)).toEqual({ code: "TOOL_POLICY_DENIED", message: "请先在 Bot 设置中允许其他 Agent 调用" });
    expect(fixtures.start).not.toHaveBeenCalled();
    const before = readPersonalAgentProfile(bot.id);
    expect(await savePersonalAgentProfile({ ...before, allowAgentDelegation: true }, before, bot.id)).toBe(true);
    fixtures.start.mockReturnValue({ completion: Promise.resolve() });
    fixtures.isSessionRunning.mockReturnValue(true);
    const first = await callBotSessionTool("bot_delegate", input, source);
    expect(first).toMatchObject({ status: "running", botId: bot.id });
    expect(first).toHaveProperty("sessionId");
    const { sessionId } = first as { sessionId: string };
    expect(await callBotSessionTool("bot_delegate", input, source)).toMatchObject({ sessionId });
    expect(fixtures.start).toHaveBeenCalledTimes(1);
    await expect(callBotSessionTool("bot_delegate_status", { sessionId }, "other-session")).rejects.toThrow("未找到");
    await new SQLiteSessionStore(fixtures.dir).addEvent(sessionId, { type: "done", finalText: "日报已生成" });
    expect(await callBotSessionTool("bot_delegate_status", { sessionId }, source))
      .toMatchObject({ status: "completed", result: "日报已生成" });
  });

  it("lets Bots delegate in either direction across CA and native sessions and rejects cycles", async () => {
    const bots = await Promise.all(["甲", "乙", "丙"].map(async name => {
      const { bot } = await (await post({ action: "create-bot", profile: { ...profile, name, allowAgentDelegation: true } })).json();
      const { id } = await (await post({ action: "open", botId: bot.id })).json();
      return { id: bot.id as string, session: id as string };
    }));
    const [a, b, c] = bots as [typeof bots[number], typeof bots[number], typeof bots[number]];
    const { bot: privateBot } = await (await post({ action: "create-bot", profile: { ...profile, name: "未授权 Bot" } })).json();
    fixtures.start.mockReturnValue({ completion: Promise.resolve() });
    fixtures.isSessionRunning.mockReturnValue(true);
    const store = new SQLiteSessionStore(fixtures.dir);
    const bSession = (await store.get(b.session))!;
    const nativeB = "runtime:opencode:bot-b";
    const retired = "runtime:codex:old-bot-b";
    await store.update(b.session, { metadata: { ...bSession.metadata,
      personalAgentRuntime: { id: nativeB, engine: "opencode" }, personalAgentRuntimeIds: [retired, nativeB],
    } });
    const list = await callBotSessionTool("bot_list", {}, a.session) as { bots: Array<{ botId: string }>; canCreate: boolean };
    expect(list.canCreate).toBe(false);
    expect(list.bots.map(bot => bot.botId).sort()).toEqual([b.id, c.id].sort());
    const task = (target: string) => ({ botId: target, requestId: "handoff", task: "验证交办" });
    await expect(callBotSessionTool("bot_delegate", task(privateBot.id), a.session)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(callBotSessionTool("bot_delegate", task(a.id), a.session)).rejects.toThrow("当前或上游");
    const tools = customerBotSessionTools(a.session);
    expect(tools.map(tool => tool.name)).toEqual(["bot_list", "bot_delegate", "bot_delegate_status", "bot_schedule"]);
    const context = { sessionId: a.session, workingDirectory: fixtures.dir };
    const forwarded = await tools.find(tool => tool.name === "bot_delegate")!.execute(task(b.id), context);
    expect(forwarded.isError).not.toBe(true);
    const aToB = JSON.parse(forwarded.content);
    const schedule = customerBotSessionTools(aToB.sessionId).find(tool => tool.name === "bot_schedule")!;
    const denied = await schedule.execute({ action: "list" }, { ...context, sessionId: aToB.sessionId });
    expect(denied.isError).toBe(true);
    expect(JSON.parse(denied.content)).toEqual({ code: "TOOL_POLICY_DENIED", message: "请在 Bot 自己的对话中管理定时任务" });
    const bToA = await callBotSessionTool("bot_delegate", task(a.id), nativeB);
    expect(bToA).toMatchObject({ botId: a.id, status: "running" });
    await expect(callBotSessionTool("bot_delegate", task(c.id), retired)).rejects.toThrow("已停用");
    await expect(callBotSessionTool("bot_create", { requestId: "create", name: "越权" }, nativeB)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(callBotSessionTool("bot_delegate", task(a.id), aToB.sessionId)).rejects.toThrow("当前或上游");
    const { sessionId: cTask } = await callBotSessionTool("bot_delegate", task(c.id), aToB.sessionId) as { sessionId: string };
    await expect(callBotSessionTool("bot_delegate", task(a.id), cTask)).rejects.toThrow("当前或上游");
    await expect(callBotSessionTool("bot_delegate_status", { sessionId: cTask }, a.session)).rejects.toThrow("未找到");
    await store.addEvent(cTask, { type: "done", finalText: "丙已回复" });
    await expect(callBotSessionTool("bot_delegate_status", { sessionId: cTask }, aToB.sessionId)).resolves.toMatchObject({
      status: "completed", result: "丙已回复",
    });
    expect(fixtures.start).toHaveBeenCalledTimes(3);
  });

  it("pages only the selected Bot's sessions, even if the cursor session has been removed", async () => {
    const overview = await (await get()).json();
    const botId = overview.bot.id;
    const query = `?view=conversations&botId=${botId}`;
    const { id: main } = await (await post({ action: "open", botId })).json();
    const other = (await (await post({ action: "create-bot", profile })).json()).bot.id;
    await post({ action: "new-conversation", botId: other, title: "另一个 Bot 的会话" });

    const store = new SQLiteSessionStore(fixtures.dir);
    const timestamp = "2026-12-10T09:00:00.000Z";
    const ids = Array.from({ length: 21 }, (_, index) => "personal-agent:page-" + String(index).padStart(2, "0"));
    for (const id of ids.slice(2)) {
      await store.create({ id, title: id, projectId: "", metadata: { personalAgentBotId: botId },
        status: "idle", messages: [], events: [], created: timestamp, updated: timestamp });
    }
    const exactlyTwenty = await (await get(query)).json();
    expect(exactlyTwenty.items).toHaveLength(20);
    expect(exactlyTwenty.nextCursor).toBeNull();

    for (const id of ids.slice(0, 2)) {
      await store.create({ id, title: id, projectId: "", metadata: { personalAgentBotId: botId },
        status: "idle", messages: [], events: [], created: timestamp, updated: timestamp });
    }
    const first = await (await get(query)).json();
    expect(first.items.map((item: { id: string }) => item.id)).toEqual([main, ...ids.slice(2).reverse()]);
    expect(first.items[0]).toMatchObject({ main: true });
    expect(first.nextCursor).toEqual(expect.any(String));
    expect((await post({ action: "delete-conversation", botId, sessionId: ids[2] })).status).toBe(200);
    const last = await (await get(`${query}&cursor=${first.nextCursor}`)).json();
    expect(last.items.map((item: { id: string }) => item.id)).toEqual([ids[1], ids[0]]);
    expect(last.nextCursor).toBeNull();
    expect((await get(`${query}&cursor=invalid`)).status).toBe(400);
  });

  it("previews only the last user input in each Bot main session", async () => {
    const { bot } = await (await post({ action: "create-bot", profile })).json();
    const { id } = await (await post({ action: "open", botId: bot.id })).json();
    const other = await (await post({ action: "new-conversation", botId: bot.id, title: "other" })).json();
    const store = new SQLiteSessionStore(fixtures.dir);
    await store.replaceMessages(id, [
      { role: "user", content: "first" },
      { role: "user", content: "latest\n  question" },
      { role: "assistant", content: "private response" },
    ]);
    await store.replaceMessages(other.id, [{ role: "user", content: "other request" }]);
    expect(personalAgentMainPreviews().get(id)).toBe("latest question");
    expect(personalAgentMainPreviews().has(other.id)).toBe(false);
    expect((await post({ action: "delete-bot", botId: bot.id })).status).toBe(200);
    expect(personalAgentMainPreviews().has(id)).toBe(false);
  });

  it("deletes the main transcript without deleting the Bot or exposing its private backing thread", async () => {
    const { bot } = await (await post({ action: "create-bot", profile })).json();
    const { id } = await (await post({ action: "open", botId: bot.id })).json();
    const store = new SQLiteSessionStore(fixtures.dir);
    const backing = "runtime:codex:private-bot-thread";
    await store.update(id, { metadata: { personalAgentBotId: bot.id, personalAgentRuntimeIds: [backing] } });
    await store.replaceMessages(id, [{ role: "user", content: "旧记录" }]);
    await store.addEvent(id, { type: "done", finalText: "完成" });
    const action = { action: "delete-conversation", botId: bot.id, sessionId: id };

    expect((await post(action, { "content-type": "application/json" })).status).toBe(403);
    expect((await post({ ...action, botId: "personal-agent" })).status).toBe(404);
    fixtures.isSessionRunning.mockReturnValueOnce(true);
    expect((await post(action)).status).toBe(409);
    expect((await store.get(id))?.messages).toHaveLength(1);
    expect((await post(action)).status).toBe(200);

    const db = getDatabase(fixtures.dir).db;
    expect(await store.get(id)).toBeNull();
    expect(db.prepare("SELECT 1 FROM messages WHERE session_id = ?").get(id)).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM events WHERE session_id = ?").get(id)).toBeUndefined();
    expect(needsPersonalAgentDevice(backing)).toBe(true);
    expect((await (await get("?view=directory")).json()).bots).toContainEqual(bot);
    expect(await (await get(`?view=conversations&botId=${bot.id}`)).json()).toEqual({ items: [], nextCursor: null });
  });

  it("opens legacy Bot directories and adds the deletion marker without changing stored profiles", async () => {
    const db = getDatabase(fixtures.dir).db;
    db.exec(`CREATE TABLE personal_agent_bots (
      id TEXT PRIMARY KEY NOT NULL, main_session_id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, created_at INTEGER NOT NULL
    )`);
    const savedProfile = JSON.stringify({ ...profile, name: "旧版 Bot" });
    db.prepare("INSERT INTO personal_agent_bots VALUES (?, ?, ?, ?)").run("legacy-bot", "personal-agent:legacy-bot", savedProfile, 1);
    const directory = await (await get("?view=directory")).json();
    expect(directory.bots.map((item: { id: string }) => item.id)).toEqual(["personal-agent", "legacy-bot"]);
    expect((await post({ action: "delete-bot", botId: "legacy-bot" })).status).toBe(200);
    expect(db.prepare("SELECT payload, deleted_at FROM personal_agent_bots WHERE id = ?").get("legacy-bot")).toEqual({
      payload: savedProfile, deleted_at: expect.any(Number),
    });
  });

  it("protects the default Bot and removes deleted specialists from dispatch and open targets", async () => {
    const { bot } = await (await post({ action: "create-bot", profile: { ...profile, name: "评审 Bot", instructions: "审查变更" } })).json();
    const { id } = await (await post({ action: "open", botId: bot.id })).json();
    const host = { start: vi.fn(), phase: vi.fn() };
    const tools = personalAgentTools("delete-test", "personal-agent", undefined, host);
    const list = tools.find(tool => tool.name === "personal_agent_bots")!;
    const context = { sessionId: "personal-agent", workingDirectory: fixtures.dir };
    expect(JSON.parse((await list.execute({}, context)).content)).toEqual([{ botId: bot.id, name: "评审 Bot", role: "审查变更" }]);
    expect((await post({ action: "delete-bot", botId: "personal-agent" })).status).toBe(400);
    expect((await post({ action: "delete-bot", botId: bot.id }, {})).status).toBe(403);
    expect((await post({ action: "delete-bot", botId: bot.id })).status).toBe(200);
    expect((await post({ action: "delete-bot", botId: bot.id })).status).toBe(200);
    expect((await (await get("?view=directory")).json()).bots.map((item: { id: string }) => item.id)).toEqual(["personal-agent"]);
    expect(JSON.parse((await list.execute({}, context)).content)).toEqual([]);
    const dispatch = tools.find(tool => tool.name === "personal_agent_delegate")!;
    expect(await dispatch.execute({ botId: bot.id, task: "执行评审" }, context)).toMatchObject({ isError: true });
    expect(host.start).not.toHaveBeenCalled();
    expect((await post({ action: "open", botId: bot.id, sessionId: id })).status).toBe(400);
    expect(await new SQLiteSessionStore(fixtures.dir).get(id)).toBeTruthy();
  });

  it("dispatches once per originating turn, scopes progress to that conversation and preserves the target Bot identity", async () => {
    const { bot } = await (await post({ action: "create-bot", profile: { ...profile, name: "计划 Bot" } })).json();
    const { id: otherSource } = await (await post({ action: "new-conversation", botId: "personal-agent", title: "另外的对话" })).json();
    const store = new SQLiteSessionStore(fixtures.dir);
    const host = { start: vi.fn(() => ({ completion: Promise.resolve() })), phase: vi.fn(() => "running" as const) };
    const context = { sessionId: "personal-agent", workingDirectory: fixtures.dir };
    const tools = personalAgentTools("same-turn", context.sessionId, undefined, host);
    const dispatch = tools.find(tool => tool.name === "personal_agent_delegate")!;
    const task = { botId: bot.id, task: "安排发布计划" };
    const results = await Promise.all([dispatch.execute(task, context), dispatch.execute(task, context)]);
    const [first, second] = results.map(result => JSON.parse(result.content));
    expect(first).toEqual(second);
    expect(host.start).toHaveBeenCalledTimes(1);
    expect(host.start).toHaveBeenCalledWith(task.task, first.sessionId);
    expect(first).toMatchObject({ botId: bot.id, botName: "计划 Bot", status: "running" });
    expect(await store.get(first.sessionId)).toMatchObject({ metadata: { personalAgentBotId: bot.id }, messages: [] });
    expect(personalAgentTools("worker", first.sessionId, undefined, host).map(tool => tool.name)).not.toContain("personal_agent_delegate");
    expect((await (await post({ action: "open", botId: bot.id, sessionId: first.sessionId })).json()).id).toBe(first.sessionId);
    const otherStatus = personalAgentTools("another-turn", otherSource, undefined, host).find(tool => tool.name === "personal_agent_delegate_status")!;
    expect(await otherStatus.execute({ sessionId: first.sessionId }, { ...context, sessionId: otherSource })).toMatchObject({ isError: true });
    await store.addEvent(first.sessionId, { type: "done", finalText: "计划已完成" });
    const status = tools.find(tool => tool.name === "personal_agent_delegate_status")!;
    expect(JSON.parse((await status.execute({ sessionId: first.sessionId }, context)).content)).toMatchObject({ status: "completed", result: "计划已完成" });
  });

  it("creates a separate Bot with its own profile and the selected history prefix", async () => {
    const sourceProfile = { ...profile, name: "原 Bot", memory: "用户偏好", instructions: "用中文", dispatchPermissionMode: "request-approval" as const };
    const { bot: original } = await (await post({ action: "create-bot", profile: sourceProfile })).json();
    const { id } = await (await post({ action: "open", botId: original.id })).json();
    const store = new SQLiteSessionStore(fixtures.dir);
    const reply = { role: "assistant" as const, content: "第一轮完成" };
    const transcript = [{ role: "user" as const, content: "第一轮" }, reply, { role: "user" as const, content: "第二轮" }];
    await store.replaceMessages(id, transcript);
    const forked = await forkCustomerSession(store, id, { messageId: sessionHistoryMessageId(1, reply) }, false);
    const { bots } = await (await get("?view=directory")).json();
    const copy = bots.find((bot: { mainSessionId: string }) => bot.mainSessionId === forked.id);
    expect(copy).toMatchObject({ name: "原 Bot（分叉）" });
    expect(copy.id).not.toBe(original.id);
    expect(forked.canDelete).toBe(false);
    expect(readPersonalAgentProfile(copy.id)).toMatchObject({ ...sourceProfile, name: copy.name });
    expect(await store.get(forked.id)).toMatchObject({
      messages: transcript.slice(0, 2), events: [], metadata: { personalAgentBotId: copy.id, forkedFrom: id },
    });
    expect((await store.get(id))?.messages).toEqual(transcript);
    expect((await (await post({ action: "open", botId: copy.id })).json()).id).toBe(forked.id);
  });

  it("applies cloud Bot permissions on the authorized node before queueing", async () => {
    const sessionId = "runtime:codex:node";
    fixtures.runtime.create.mockResolvedValue({ id: sessionId });
    fixtures.runtime.get.mockResolvedValue({
      id: sessionId, cwd: join(fixtures.dir, "refund"), agentType: "codex", occupancy: "available", permissionMode: "request-approval",
    });
    fixtures.runtime.enqueueMessage.mockResolvedValue({ started: true });
    expect(await executeCloudNodeCommand({ action: "projects" })).toMatchObject([{ id: "refund" }]);
    expect(await executeCloudNodeCommand({
      action: "dispatch", requestId: "cloud-test", projectId: "refund", agentType: "codex", task: "查看项目", permissionMode: "full-access",
    })).toEqual({ sessionId, status: "running" });
    expect(fixtures.runtime.setPermissionMode).toHaveBeenCalledWith(sessionId, "full-access");
    expect(fixtures.runtime.setPermissionMode.mock.invocationCallOrder[0])
      .toBeLessThan(fixtures.runtime.enqueueMessage.mock.invocationCallOrder[0]!);
  });

  it("reads every visible workspace root across Agents and pages within the permitted directories", async () => {
    const registered = join(fixtures.dir, "refund");
    const app = join(fixtures.dir, "app");
    const docs = join(fixtures.dir, "docs");
    const hidden = join(fixtures.dir, "hidden");
    for (const root of [app, docs, hidden]) mkdirSync(root);
    const outside = mkdtempSync(join(tmpdir(), "agentroam-outside-"));
    directories.push(outside);
    writeFileSync(join(fixtures.dir, ".agent-data", "removed-workspaces.json"), JSON.stringify([
      { agentType: "codex", workspaceId: "hidden", roots: [hidden] },
    ]));
    fixtures.runtime.listWorkspaces.mockImplementation(async (agentType, { cursor }) => {
      if (agentType === "zcode") throw new Error("runtime unavailable");
      if (agentType === "opencode") return { data: [{ agentType, name: "Duplicate", roots: [app] }], nextCursor: null };
      if (agentType !== "codex") return { data: [], nextCursor: null };
      return cursor === null
        ? { data: [{ agentType, name: "Group", roots: [registered, app] }, { agentType, workspaceId: "hidden", roots: [hidden] }], nextCursor: "more" }
        : { data: [{ agentType, name: "Docs", roots: [docs] }, { agentType, roots: [outside, join(fixtures.dir, "missing")] }], nextCursor: null };
    });

    const { projects } = await (await get("?view=directory")).json();
    expect(projects).toEqual([
      { id: "refund", name: "Refund", path: registered },
      { id: expect.stringMatching(/^workspace-directory-/), name: "app", path: app },
      { id: expect.stringMatching(/^workspace-directory-/), name: "Docs", path: docs },
    ]);
    const list = personalAgentTools("list", "personal-agent").find(tool => tool.name === "personal_agent_projects")!;
    const result = await list.execute({}, { sessionId: "personal-agent", workingDirectory: fixtures.dir });
    expect(JSON.parse(result.content)).toEqual(projects);
    expect(fixtures.runtime.listWorkspaces).toHaveBeenCalledWith("codex", { cursor: "more", limit: 200 });
  });

  it("dispatches to a discovered directory and keeps its receipt after project registration", async () => {
    const cwd = join(fixtures.dir, "app");
    mkdirSync(cwd);
    fixtures.runtime.listWorkspaces.mockResolvedValue({ data: [{ agentType: "codex", name: "App", roots: [cwd] }], nextCursor: null });
    const project = (await personalAgentProjects()).find(item => item.path === cwd)!;
    fixtures.runtime.create.mockResolvedValue({ id: "runtime:codex:workspace" });
    fixtures.runtime.enqueueMessage.mockResolvedValue({ started: true });
    fixtures.runtime.messageSnapshot.mockResolvedValue({ events: [{ event: { type: "done", finalText: "已完成" } }] });

    const receipt = await dispatchPersonalAgentJob({ runId: "workspace-turn", projectId: project.id, task: "查看项目" });
    expect(receipt).toMatchObject({ projectId: project.id, status: "running" });
    expect(fixtures.runtime.create).toHaveBeenCalledWith({ agentType: "codex", cwd, title: expect.any(String) });
    expect(fixtures.runtime.setPermissionMode).toHaveBeenCalledWith("runtime:codex:workspace", "full-access");
    await new SQLiteProjectStore(fixtures.dir).create({ id: "registered-app", name: "App", description: cwd, created: "2026-12-07", updated: "2026-12-07" });
    fixtures.runtime.listWorkspaces.mockResolvedValue({ data: [], nextCursor: null });
    const overview = await (await get()).json();
    expect(overview.projects).toContainEqual({ id: "registered-app", name: "App", path: cwd });
    expect(overview.jobs).toMatchObject([{ id: receipt.id, projectId: "registered-app", status: "completed" }]);
  });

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

  it("keeps Bot memory editable and stored across disable and re-enable", async () => {
    const created = await post({ action: "create-bot", profile: { ...profile, memory: "原有记忆" } });
    expect(created.status).toBe(201);
    const { bot } = await created.json();
    const read = async () => (await (await get(`?botId=${bot.id}`)).json()).profile;
    const legacy = await read();
    const disable = await post({ action: "configure", botId: bot.id, previous: legacy, profile: { ...legacy, memoryEnabled: false } });
    expect(disable.status).toBe(200);
    const disabled = await read();
    expect(disabled).toMatchObject({ memory: "原有记忆", memoryEnabled: false });
    expect(personalAgentTools("disabled-turn", bot.mainSessionId).map(tool => tool.name)).not.toContain("personal_agent_remember");

    const enable = await post({ action: "configure", botId: bot.id, previous: disabled, profile: { ...disabled, memoryEnabled: true, memory: "更新后的记忆" } });
    expect(enable.status).toBe(200);
    expect(await read()).toMatchObject({ memory: "更新后的记忆", memoryEnabled: true });
    expect(personalAgentTools("enabled-again", bot.mainSessionId).map(tool => tool.name)).not.toContain("personal_agent_remember");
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
    expect(fixtures.runtime.setPermissionMode).toHaveBeenCalledWith("runtime:codex:child", "full-access");

    const recovered = await dispatchPersonalAgentJob(input);
    expect(recovered).toMatchObject({ id: queued.id, status: "completed", result: "预发验证成功" });
    expect(fixtures.runtime.create).toHaveBeenCalledTimes(1);
    expect(fixtures.runtime.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(fixtures.runtime.messageSnapshot).toHaveBeenCalledWith("runtime:codex:child", queued.id);
    expect(await personalAgentJobs()).toEqual([recovered]);
  });

  it("keeps a terminal receipt when a duplicate request reconciles before enqueue responds", async () => {
    let acknowledgeQueue!: (value: { started: boolean }) => void;
    const queueAcknowledgement = new Promise<{ started: boolean }>(resolve => { acknowledgeQueue = resolve; });
    let signalEnqueue!: () => void;
    const enqueueCalled = new Promise<void>(resolve => { signalEnqueue = resolve; });
    fixtures.runtime.create.mockResolvedValue({ id: "runtime:codex:child" });
    fixtures.runtime.enqueueMessage.mockImplementationOnce(() => {
      signalEnqueue();
      return queueAcknowledgement;
    });
    fixtures.runtime.messageSnapshot.mockResolvedValue({ events: [{ event: { type: "done", finalText: "执行完成" } }] });

    const input = { runId: "same-turn", projectId: "refund", task: "查看项目" };
    const first = dispatchPersonalAgentJob(input);
    await Promise.race([enqueueCalled, first.then(() => { throw new Error("dispatch returned before enqueue"); })]);
    try {
      const duplicate = await dispatchPersonalAgentJob(input);
      expect(duplicate).toMatchObject({ status: "completed", result: "执行完成" });
    } finally {
      acknowledgeQueue({ started: true });
    }

    const receipt = await first;
    expect(receipt).toMatchObject({ status: "completed", result: "执行完成" });
    expect(fixtures.runtime.create).toHaveBeenCalledTimes(1);
    expect(fixtures.runtime.enqueueMessage).toHaveBeenCalledTimes(1);
    expect(await personalAgentJobs()).toEqual([receipt]);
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
    expect(fixtures.runtime.setPermissionMode).toHaveBeenCalledWith("runtime:claude-code:child", "full-access");
    await expect(dispatchPersonalAgentJob({
      runId: "denied", projectId: "refund", agentType: "opencode", task: "核对项目", sourceSessionId: bot.mainSessionId,
    })).rejects.toThrow("此 Bot 未启用该 Agent");
    expect(fixtures.runtime.enqueueMessage).toHaveBeenCalledTimes(1);
  });

  it("uses the selected Bot's default for new dispatches and checks permissions before continuing", async () => {
    const previous = readPersonalAgentProfile();
    expect((await post({ action: "configure", profile: { ...previous, dispatchPermissionMode: "full-access" }, previous })).status).toBe(200);
    expect((await (await get()).json()).profile.dispatchPermissionMode).toBe("full-access");
    const { bot: other } = await (await post({ action: "create-bot", profile: { ...profile, dispatchPermissionMode: "request-approval" } })).json();
    fixtures.runtime.create.mockResolvedValue({ id: "runtime:codex:child" });
    fixtures.runtime.enqueueMessage.mockResolvedValue({ started: true });
    await dispatchPersonalAgentJob({ runId: "new-full", projectId: "refund", task: "查看项目" });
    await dispatchPersonalAgentJob({ runId: "new-restricted", projectId: "refund", task: "查看项目", sourceSessionId: other.mainSessionId });
    expect(fixtures.runtime.setPermissionMode.mock.calls).toEqual([
      ["runtime:codex:child", "full-access"], ["runtime:codex:child", "request-approval"],
    ]);

    const continuation = { projectId: "refund", sessionId: "runtime:codex:child", task: "继续查看" };
    const target = { id: continuation.sessionId, cwd: join(fixtures.dir, "refund"), occupancy: "available" };
    fixtures.runtime.get.mockResolvedValue({ ...target, permissionMode: "request-approval" });
    expect(await dispatchPersonalAgentJob({ ...continuation, runId: "wrong-permission" })).toMatchObject({ status: "failed" });
    fixtures.runtime.get.mockResolvedValue({ ...target, permissionMode: "full-access" });
    expect(await dispatchPersonalAgentJob({ ...continuation, runId: "same-permission" })).toMatchObject({ status: "running" });
    expect(fixtures.runtime.enqueueMessage).toHaveBeenCalledTimes(3);
  });

  it("uses a real terminal event rather than partial output as a receipt", () => {
    expect(settledPersonalAgentJob([{ type: "text_chunk", text: "正在运行" }])).toBeUndefined();
    expect(settledPersonalAgentJob([{ type: "error", message: "模型离线" }])).toEqual({ status: "failed", result: "模型离线" });
    expect(settledPersonalAgentJob([{ type: "turn_aborted" }])).toEqual({ status: "cancelled" });
  });

  it.each([
    { revoke: false, discovered: false, restricted: true },
    { revoke: false, discovered: false },
    { revoke: false, discovered: true },
    { revoke: true, discovered: false },
  ])("checks the scheduled watch's directory, Agent and permission (revoked: $revoke, discovered: $discovered, restricted: $restricted)", async ({ revoke, discovered, restricted }) => {
    const { bot } = await (await post({ action: "create-bot", profile: restricted ? { ...profile, dispatchPermissionMode: "request-approval" } : profile })).json();
    const { id: topic } = await (await post({ action: "new-conversation", botId: bot.id, title: "定时跟进" })).json();
    const { db, scheduler, todos } = todoServices();
    db.prepare("INSERT INTO settings(key,value) VALUES('todo.serviceId',?)").run(JSON.stringify("test-service"));
    fixtures.runtime.health.mockResolvedValue([{ agentType: "codex", available: true }]);
    const cwd = join(fixtures.dir, discovered ? "app" : "refund");
    if (discovered) {
      mkdirSync(cwd);
      fixtures.runtime.listWorkspaces.mockResolvedValue({ data: [{ agentType: "codex", name: "App", roots: [cwd] }], nextCursor: null });
    }
    const projectId = (await personalAgentProjects()).find(project => project.path === cwd)!.id;
    fixtures.runtime.get.mockResolvedValue({
      id: "runtime:codex:watched", cwd, status: "active",
      messages: [{ role: "assistant", content: "最新进展" }],
    });
    fixtures.runtime.create.mockResolvedValue({ id: "runtime:codex:scheduled" });
    fixtures.runtime.messageSnapshot.mockResolvedValue({ events: [] });
    const at = Date.now() + 60000;
    const tool = personalAgentTools("turn-watch", topic).find(item => item.name === "personal_agent_schedule")!;
    const result = await tool.execute({
      projectId, sessionId: "runtime:codex:watched", title: "跟进进度", task: "汇报进度",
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
      expect(fixtures.runtime.setPermissionMode).toHaveBeenCalledWith("runtime:codex:scheduled", restricted ? "request-approval" : "full-access");
      expect(fixtures.runtime.enqueueMessage).toHaveBeenCalledWith("runtime:codex:scheduled", {
        sourceMessageId: expect.any(String), content: expect.stringContaining("最新进展"),
      });
    }
  });
});

it("round trips per-Bot local tools and rejects invalid or unauthorized directory entries", async () => {
  const { bot } = await (await post({ action: "create-bot", profile })).json();
  const previous = readPersonalAgentProfile(bot.id);
  const root = join(fixtures.dir, "refund");
  const localTools = { shell: false, read: true, write: true, mode: "request-approval", directories: [root] };
  const next = { ...previous, delegationEnabled: false, localTools };
  for (const directories of [["../outside"], ["/"], [join(root, "missing")]]) {
    const response = await post({ action: "configure", botId: bot.id, previous,
      profile: { ...next, localTools: { ...localTools, directories } } });
    expect(response.status).toBe(400);
  }
  expect((await post({ action: "configure", botId: bot.id, profile: next, previous })).status).toBe(200);
  expect(readPersonalAgentProfile(bot.id)).toMatchObject(next);
  expect(readPersonalAgentProfile().localTools).toBeUndefined();
});
