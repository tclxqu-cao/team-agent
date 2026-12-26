import { createHash } from "node:crypto";
import { ComputerTool, computerActionSchema, type ComputerObservation } from "@agent/computer-use";
import type { ITool } from "@agent/core";
import { z } from "zod";
import { DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION, type PersonalAgentJob } from "../../shared/src/contracts/personal-agent";
import { workspaceCloudDevices, callCloudDevice } from "./cloud-device-runtime";
import { personalAgentBotForSession, personalAgentComputerEnabled, personalAgentDatabase, personalAgentTypes, readPersonalAgentProfile } from "./personal-agent/personal-agent-store";

export function cloudPersonalAgentTools(userId: string, botId: string, sessionId: string, runId: string, makeTool: (
  name: string, description: string, fields: Record<string, { description: string; max: number; optional?: boolean }>,
  execute: (input: Record<string, string>, signal?: AbortSignal) => Promise<unknown> | unknown,
) => ITool): ITool[] {
  const deviceId = { description: "personal_agent_devices 返回的电脑 ID", max: 100 };
  const projectId = { description: "personal_agent_projects 返回的项目 ID", max: 400 };
  const targetSession = { description: "personal_agent_sessions 返回的会话 ID", max: 400 };
  const profile = () => readPersonalAgentProfile(botId);
  const allowedDevices = async () => {
    const allowed = new Set(profile().deviceIds ?? []);
    return (await workspaceCloudDevices(userId)).filter(device => allowed.has(device.id));
  };
  const resolveDevice = async (id: string) => {
    const device = (await allowedDevices()).find(candidate => candidate.id === id);
    if (!device) throw new Error("请在编辑 Bot 中授权这台电脑");
    return device;
  };
  const invoke = async <T>(device: string, command: object, signal?: AbortSignal) => {
    if (!(profile().deviceIds ?? []).includes(device)) throw new Error("请在编辑 Bot 中授权这台电脑");
    return callCloudDevice<T>(userId, device, command, signal);
  };
  const tools = [
    makeTool("personal_agent_devices", "查询本 Bot 可使用的电脑及在线状态", {}, async () =>
      (await allowedDevices()).map(({ id, name, online, catalog }) => ({
        id, name, online, agents: catalog?.agents.filter(type => personalAgentTypes(profile()).some(value => value === type)) ?? [],
      }))),
    makeTool("personal_agent_projects", "查看授权电脑的项目和 Agent 目录", { deviceId }, async ({ deviceId }, signal) => {
      const device = await resolveDevice(deviceId);
      if (device.online) return invoke(deviceId, { action: "projects" }, signal);
      return (device.catalog?.projects ?? []).filter(project => !project.agentType
        || personalAgentTypes(profile()).some(type => type === project.agentType));
    }),
    makeTool("personal_agent_sessions", "查看指定电脑的项目会话", { deviceId, projectId }, async ({ deviceId, projectId }, signal) => {
      const device = await resolveDevice(deviceId);
      const sessions = device.online
        ? await invoke<{ agentType: string }[]>(deviceId, { action: "sessions", projectId }, signal)
        : device.catalog?.sessions.filter(item => item.projectId === projectId) ?? [];
      return sessions.filter(item => personalAgentTypes(profile()).some(type => item.agentType === type));
    }),
    makeTool("personal_agent_session_status", "按需读取指定电脑会话的记录", {
      deviceId, projectId, sessionId: targetSession,
      before: { description: "上一页返回的历史游标。首次查询时省略", max: 1000, optional: true },
    }, ({ deviceId, projectId, sessionId, before }, signal) => {
        if (!personalAgentTypes(profile()).some(type => type === sessionId.split(":")[1])) throw new Error("此 Bot 未启用该 Agent");
        return invoke(deviceId, { action: "history", projectId, sessionId, before }, signal);
      }),
    makeTool("personal_agent_dispatch", "将任务交给指定电脑上的已启用 Agent", {
      deviceId, projectId, sessionId: { ...targetSession, optional: true },
      agentType: { description: "Bot 已启用的 Agent 类型", max: 40, optional: true },
      task: { description: "用户交办的任务", max: 12_000 },
    }, async ({ deviceId, projectId, sessionId: target, agentType, task }, signal) => {
      const type = agentType ?? target?.split(":")[1];
      if (!personalAgentTypes(profile()).some(allowed => allowed === type)) throw new Error("请选择此 Bot 已启用的 Agent");
      if (target && target.split(":")[1] !== type) throw new Error("选择的 Agent 与原会话的 Agent 不一致");
      const permissionMode = profile().dispatchPermissionMode ?? DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION;
      const device = await resolveDevice(deviceId);
      if (!device.online) throw new Error("目标电脑离线");
      const id = "cloud-" + createHash("sha256").update(JSON.stringify([userId, runId, deviceId, projectId, target, type, task])).digest("hex");
      const pending = { id, deviceId, projectId, task, sessionId: target, status: "pending" as const };
      const db = personalAgentDatabase();
      const admission = db.prepare("INSERT OR IGNORE INTO personal_agent_jobs (id, payload, updated_at, bot_id, source_session_id) VALUES (?, ?, ?, ?, ?)")
        .run(id, JSON.stringify(pending), Date.now(), botId, sessionId);
      if (!admission.changes) {
        const saved = db.prepare("SELECT payload FROM personal_agent_jobs WHERE id = ? AND bot_id = ? AND source_session_id = ?")
          .get(id, botId, sessionId) as { payload: string } | undefined;
        if (!saved) throw new Error("任务回执身份不匹配");
        const job = JSON.parse(saved.payload) as PersonalAgentJob;
        if (job.status !== "pending") return job;
      }
      const result = await invoke<{ sessionId: string; status: PersonalAgentJob["status"] }>(
        deviceId, { action: "dispatch", requestId: id, projectId, sessionId: target, agentType: type, task,
          ...(permissionMode === "full-access" ? { permissionMode } : {}) }, signal);
      const job = { ...pending, ...result };
      db.prepare("UPDATE personal_agent_jobs SET payload=?, updated_at=? WHERE id=?").run(JSON.stringify(job), Date.now(), id);
      return job;
    }),
    makeTool("personal_agent_jobs", "查看本会话的任务回执", {}, () => cloudPersonalAgentJobs(userId, botId, sessionId)),
  ];
  const computer = new ComputerTool({ status: async () => ({ available: true }), execute: async () => { throw new Error("请选择电脑"); } });
  if (personalAgentComputerEnabled(profile())) tools.push({
    name: computer.name, description: "在 deviceId 指定的已授权电脑执行 computer 动作。先观察桌面，再执行键鼠操作。",
    authorization: "direct",
    schema: z.object({ deviceId: z.string().uuid(), input: computerActionSchema }).strict(),
    parameters: {
      type: "object", additionalProperties: false, required: ["deviceId", "input"],
      properties: { deviceId: { type: "string", description: deviceId.description }, input: computer.parameters },
    },
    async execute(params, ctx) {
      const { deviceId, input } = z.object({ deviceId: z.string().uuid(), input: computerActionSchema }).parse(params);
      const remote = new ComputerTool({
        status: async () => ({ available: true }),
        execute: async (action, signal) => {
          if (!personalAgentComputerEnabled(profile())) throw new Error("此 Bot 的电脑操作已关闭");
          return invoke<ComputerObservation>(deviceId, { action: "computer", runId, input: action }, signal);
        },
      });
      return remote.execute(input, ctx);
    },
  });
  return tools;
}

export async function cloudPersonalAgentJobs(userId: string, botId: string, sessionId?: string): Promise<PersonalAgentJob[]> {
  if (sessionId && personalAgentBotForSession(sessionId) !== botId) throw new Error("Bot 会话身份不匹配");
  const devices = new Map((await workspaceCloudDevices(userId)).map(device => [device.id, device]));
  const allowed = new Set(readPersonalAgentProfile(botId).deviceIds ?? []);
  const params = sessionId ? [botId, sessionId] : [botId];
  const rows = personalAgentDatabase().prepare(`SELECT payload FROM personal_agent_jobs WHERE bot_id=?
      ${sessionId ? "AND source_session_id=?" : ""} ORDER BY updated_at DESC LIMIT 24`).all(...params) as { payload: string }[];
  const terminal = new Set(["completed", "failed", "cancelled", "needs_review"]);
  return Promise.all(rows.map(row => JSON.parse(row.payload) as PersonalAgentJob)
    .filter(job => job.deviceId && allowed.has(job.deviceId) && devices.has(job.deviceId))
    .map(async job => {
      if (!job.deviceId || terminal.has(job.status) || !devices.get(job.deviceId)?.online) return job;
      try {
        const result = await callCloudDevice<Pick<PersonalAgentJob, "status" | "sessionId" | "result">>(userId, job.deviceId, {
          action: "job", projectId: job.projectId, requestId: job.id,
        }, AbortSignal.timeout(6_000));
        if (result.sessionId && result.sessionId !== job.sessionId || terminal.has(result.status)) {
          personalAgentDatabase().prepare("UPDATE personal_agent_jobs SET payload=?, updated_at=? WHERE id=? AND payload=?")
            .run(JSON.stringify({ ...job, ...result }), Date.now(), job.id, JSON.stringify(job));
        }
        return { ...job, ...result };
      } catch { return job; }
    }));
}
