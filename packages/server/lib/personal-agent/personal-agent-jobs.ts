import { createHash } from "node:crypto";
import { normalizeToolPermissionMode, type AgentEvent, type NativeAgentType } from "@agent/core";
import type { UnifiedSessionDetail } from "@agent/native-runtime";
import {
  DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION, PERSONAL_AGENT_SESSION_ID,
  type PersonalAgentBot, type PersonalAgentJob, type PersonalAgentProfile,
} from "@agent/shared/contracts/personal-agent";
import type { NativeRuntimePort } from "../native-runtime/native-runtime-service";

export type PersonalAgentJobRecord = PersonalAgentJob & { updatedAt: number };
export type PersonalAgentProjectAccess = { id: string; name: string; path: string; botId: string; runtimeProjectId?: string };

export interface PersonalAgentJobRepository {
  /** Claim the receipt once or return the record already owned by another dispatch. */
  reserve(job: PersonalAgentJobRecord, botId: string, sourceSessionId: string): { created: boolean; job: PersonalAgentJobRecord };
  /** Return the latest record if another caller has already updated the receipt. */
  replaceIfCurrent(previous: PersonalAgentJobRecord, updated: PersonalAgentJobRecord): PersonalAgentJobRecord;
  list(botId: string, sourceSessionId: string | undefined, limit: number): PersonalAgentJobRecord[];
}

export interface PersonalAgentDispatch {
  runId: string;
  projectId: string;
  sessionId?: string;
  agentType?: string;
  task: string;
  sourceSessionId?: string;
}

interface PersonalAgentJobDependencies {
  jobs: PersonalAgentJobRepository;
  botForSession(sessionId: string): string;
  readBot(botId: string): Pick<PersonalAgentBot, "name">;
  readProfile(botId: string): Pick<PersonalAgentProfile, "dispatchPermissionMode">;
  resolveProject(projectId: string, botId: string): Promise<PersonalAgentProjectAccess>;
  resolveAgentType(botId: string, requested?: string): NativeAgentType;
  readProjectSession(project: PersonalAgentProjectAccess, sessionId: string): Promise<Pick<UnifiedSessionDetail, "readOnly" | "occupancy" | "permissionMode">>;
  getRuntime(): Required<Pick<NativeRuntimePort, "create" | "setPermissionMode" | "enqueueMessage" | "messageSnapshot">>;
}

const finalStates = new Set<PersonalAgentJob["status"]>(["completed", "failed", "cancelled", "needs_review"]);

export function settledPersonalAgentJob(events: readonly AgentEvent[]): Pick<PersonalAgentJob, "status" | "result"> | undefined {
  const terminal = [...events].reverse().find(event => event.type === "done" || event.type === "error" || event.type === "turn_aborted");
  if (terminal?.type === "done" && (!terminal.result || terminal.result.status === "completed")) {
    return { status: "completed", result: terminal.finalText.slice(0, 4000) || "执行已结束，请打开原会话核对产出。" };
  }
  if (terminal?.type === "turn_aborted" || terminal?.result?.status === "cancelled") return { status: "cancelled" };
  if (terminal?.type === "error") return { status: "failed", result: terminal.message.slice(0, 2000) };
  if (terminal?.type === "done") return { status: "needs_review", result: terminal.finalText.slice(0, 2000) };
  return undefined;
}

export class PersonalAgentJobService {
  constructor(private readonly dependencies: PersonalAgentJobDependencies) {}

  private permissionForBot(botId: string) {
    return this.dependencies.readProfile(botId).dispatchPermissionMode ?? DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION;
  }

  private update(job: PersonalAgentJobRecord, changes: Partial<PersonalAgentJob>): PersonalAgentJobRecord {
    return this.dependencies.jobs.replaceIfCurrent(job, { ...job, ...changes, updatedAt: Date.now() });
  }

  async dispatch(input: PersonalAgentDispatch, signal?: AbortSignal): Promise<PersonalAgentJob> {
    const sourceSessionId = input.sourceSessionId ?? PERSONAL_AGENT_SESSION_ID;
    const botId = this.dependencies.botForSession(sourceSessionId);
    const permissionMode = this.permissionForBot(botId);
    const project = await this.dependencies.resolveProject(input.projectId, botId);
    const { runId, projectId, sessionId, task } = input;
    const agentType = this.dependencies.resolveAgentType(botId, sessionId ? sessionId.split(":")[1] : input.agentType);
    if (input.agentType && input.agentType !== agentType) throw new Error("选择的 Agent 与原会话的 Agent 不一致");
    const receiptIdentity = { runId, projectId, sessionId, task,
      ...(!sessionId && agentType !== "codex" ? { agentType } : {}),
      ...(sourceSessionId === PERSONAL_AGENT_SESSION_ID ? {} : { sourceSessionId }) };
    const id = "personal-" + createHash("sha256").update(JSON.stringify(receiptIdentity)).digest("hex");
    const job: PersonalAgentJobRecord = { id, projectId: input.projectId, task: input.task, status: "pending", updatedAt: Date.now() };
    const reservation = this.dependencies.jobs.reserve(job, botId, sourceSessionId);
    if (!reservation.created) return this.refresh(reservation.job);

    const runtime = this.dependencies.getRuntime();
    let current = reservation.job;
    try {
      signal?.throwIfAborted();
      let sessionId = input.sessionId;
      if (sessionId) {
        const session = await this.dependencies.readProjectSession(project, sessionId);
        if (session.readOnly || session.occupancy === "owned-externally" || normalizeToolPermissionMode(session.permissionMode) !== permissionMode) {
          throw new Error("该会话当前不可安全接续，请新开项目会话，或在原会话检查授权设置");
        }
      } else {
        const session = await runtime.create({ agentType, cwd: project.path,
          ...(project.runtimeProjectId ? { projectId: project.runtimeProjectId } : {}),
          title: this.dependencies.readBot(botId).name + " · " + input.task.slice(0, 48) });
        sessionId = session.id;
        current = this.update(current, { sessionId });
        await runtime.setPermissionMode(sessionId, permissionMode);
      }
      if (current.sessionId !== sessionId) current = this.update(current, { sessionId });
      signal?.throwIfAborted();
      if ((await this.dependencies.resolveProject(project.id, botId)).path !== project.path) throw new Error("项目目录已变更");
      this.dependencies.resolveAgentType(botId, agentType);
      if (this.permissionForBot(botId) !== permissionMode) throw new Error("Bot 派发权限已变更，请重新派发");
    } catch (error) {
      return this.update(current, { status: "failed", result: error instanceof Error ? error.message : String(error) });
    }
    try {
      const queued = await runtime.enqueueMessage(current.sessionId!, { sourceMessageId: id, content: input.task });
      return this.update(current, { status: queued.started ? "running" : "queued" });
    } catch {
      // The request can fail after the broker durably accepts it. Keep the source
      // identity for reconciliation instead of issuing another dispatch.
      return { ...current, result: "正在核对原生队列是否已接收此任务。" };
    }
  }

  async refresh(job: PersonalAgentJobRecord): Promise<PersonalAgentJob> {
    const { id, projectId, task, sessionId } = job;
    if (finalStates.has(job.status)) return job;
    const stale = Date.now() - job.updatedAt > 120_000;
    if (!sessionId) return stale
      ? this.update(job, { status: "needs_review", result: "派发未确认，请检查项目会话后再重试。" })
      : job;
    try {
      const snapshot = await this.dependencies.getRuntime().messageSnapshot(sessionId, id);
      const events = snapshot.events.map(item => item.event);
      const settled = settledPersonalAgentJob(events);
      if (settled) return this.update(job, settled);
      if (snapshot.item?.status === "cancelled") return this.update(job, { status: "cancelled" });
      if (snapshot.item?.status === "failed" || snapshot.item?.status === "completed") {
        return this.update(job, { status: "needs_review", result: snapshot.item.lastReason || "任务已结束，请打开执行会话确认结果。" });
      }
      const resolved = new Set(events.flatMap(event => event.type === "approval_resolved" ? [event.questionId] : []));
      const waiting = events.some(event => event.type === "ask_user" && !resolved.has(event.questionId));
      const status = snapshot.runStatus === "active"
        ? waiting ? "waiting_for_human" : "running"
        : snapshot.item ? "queued" : job.status;
      if (!snapshot.item && stale) return this.update(job, { status: "needs_review", result: "运行回执暂不可用，请核对原会话。" });
      return { id, projectId, task, sessionId, status };
    } catch (error) {
      return { ...job, result: "暂时无法读取执行状态：" + (error instanceof Error ? error.message : String(error)) };
    }
  }
}
