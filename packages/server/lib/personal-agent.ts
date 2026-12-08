import { workspaceCloudDevices, cloudModeEnabled } from "./cloud-device-runtime";
import { cloudPersonalAgentJobs } from "./cloud-personal-agent-tools";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, relative, isAbsolute, sep } from "node:path";
import { HostPathPolicy, normalizeToolPermissionMode, SQLiteProjectStore, type AgentEvent } from "@agent/core";
import type { AgentWorkspace } from "@agent/native-runtime";
import { isNativeAgentType, NATIVE_AGENT_TYPES, type NativeAgentType } from "../../core/src/shared-kernel/agent-type";
import { DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION, PERSONAL_AGENT_SESSION_ID, type PersonalAgentDirectory, type PersonalAgentJob, type PersonalAgentOverview, type PersonalAgentProfile } from "../../shared/src/contracts/personal-agent";
import { businessCatalog } from "./business-catalog";
import { collaborationSessionIds } from "./collaboration/visibility";
import { getNativeRuntimeService, isNativeSessionId } from "./native-runtime-service";
import { removedWorkspaceStore } from "./removed-workspace-store";
import { getServerBaseDir } from "./server-data-dir";
import { insertPersonalAgentBot, listPersonalAgentBots, listPersonalAgentConversations, personalAgentBotForSession, personalAgentDatabase, personalAgentTypes, readPersonalAgentBot, readPersonalAgentProfile, updatePersonalAgentProfile } from "./personal-agent-store";
import { todoServices } from "./todo/todo-service";
import { anonymousPrincipal, requestPrincipal } from "./web-auth/anonymous";

const finalStates = new Set<PersonalAgentJob["status"]>(["completed", "failed", "cancelled", "needs_review"]);
export const workspaceProjectPrefix = "workspace-directory-";
type PersonalAgentProject = PersonalAgentDirectory["projects"][number];
type ProjectAccess = { id: string; name: string; path: string; botId: string };
type SavedJob = PersonalAgentJob & { updatedAt: number };

export function rememberPersonalAgentWatch(todoId: string, sessionId: string): void {
  personalAgentDatabase().prepare("INSERT OR IGNORE INTO personal_agent_watches (todo_id, session_id) VALUES (?, ?)").run(todoId, sessionId);
}

export function readPersonalAgentWatch(todoId: string): string | undefined {
  const row = personalAgentDatabase().prepare("SELECT session_id FROM personal_agent_watches WHERE todo_id = ?").get(todoId) as { session_id: string } | undefined;
  return row?.session_id;
}

function workspaceProjectId(path: string): string {
  return workspaceProjectPrefix + createHash("sha256").update(path).digest("hex");
}

async function readAgentWorkspaces(agentType: NativeAgentType): Promise<AgentWorkspace[]> {
  const runtime = getNativeRuntimeService();
  const workspaces: AgentWorkspace[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await runtime.listWorkspaces(agentType, { cursor, limit: 200 });
    workspaces.push(...page.data);
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor)) throw new Error("工作区目录加载中断");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return workspaces;
}

export async function personalAgentProjects(): Promise<PersonalAgentProject[]> {
  const policy = HostPathPolicy.fromEnvironment(process.env.AGENT_WEB_ROOTS, homedir());
  const [registered, discovered] = await Promise.all([
    new SQLiteProjectStore(getServerBaseDir()).list(),
    Promise.allSettled(NATIVE_AGENT_TYPES.map(readAgentWorkspaces)),
  ]);
  const projects = registered.flatMap(project => {
    if (!project.description?.trim() || project.id.startsWith("collaboration-")) return [];
    try {
      return [{ id: project.id, name: project.name, path: policy.assertDirectory(project.description) }];
    } catch {
      return [];
    }
  });
  const seen = new Set(projects.map(project => project.path));
  const workspaces = removedWorkspaceStore().visible(discovered.flatMap(result => result.status === "fulfilled" ? result.value : []));
  for (const workspace of workspaces) {
    for (const root of workspace.roots) {
      let path: string;
      try { path = policy.assertDirectory(root); } catch { continue; }
      if (seen.has(path)) continue;
      seen.add(path);
      const name = workspace.roots.length === 1 && workspace.name ? workspace.name : basename(path) || path;
      projects.push({ id: workspaceProjectId(path), name, path });
    }
  }
  return projects;
}

export async function personalAgentSkillNames(): Promise<string[]> {
  const skills = await businessCatalog().call("listSkills", []) as { name: string; enabled?: boolean }[];
  return skills.filter(skill => skill.enabled !== false).map(skill => skill.name).sort();
}

export async function savePersonalAgentProfile(profile: PersonalAgentProfile, previous: PersonalAgentProfile, botId = PERSONAL_AGENT_SESSION_ID): Promise<boolean> {
  return updatePersonalAgentProfile(botId, profile, previous);
}

export async function createPersonalAgentBot(profile: PersonalAgentProfile) {
  return insertPersonalAgentBot(profile);
}

export async function resolvePersonalAgentProject(projectId: string, botId = PERSONAL_AGENT_SESSION_ID): Promise<ProjectAccess> {
  const project = await new SQLiteProjectStore(getServerBaseDir()).get(projectId);
  if (project?.description?.trim() && !project.id.startsWith("collaboration-")) {
    const policy = HostPathPolicy.fromEnvironment(process.env.AGENT_WEB_ROOTS, homedir());
    return { id: project.id, name: project.name, path: policy.assertDirectory(project.description), botId };
  }
  if (projectId.startsWith(workspaceProjectPrefix)) {
    const directory = (await personalAgentProjects()).find(candidate => workspaceProjectId(candidate.path) === projectId);
    if (directory) return { ...directory, id: projectId, botId };
  }
  throw new Error("请选择现有项目");
}

export function resolvePersonalAgentType(botId: string, requested?: string): NativeAgentType {
  const allowed = personalAgentTypes(readPersonalAgentProfile(botId));
  if (!requested && allowed.length > 1) throw new Error("请选择本次任务使用的 Agent");
  const agentType = requested ?? allowed[0];
  if (!isNativeAgentType(agentType) || !allowed.includes(agentType)) throw new Error("此 Bot 未启用该 Agent，请在编辑 Bot 中设置");
  return agentType;
}

export function isPathInPersonalAgentProject(root: string, cwd: string): boolean {
  const path = relative(root, cwd);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

async function getProjectSession(project: ProjectAccess, sessionId: string, limit: number) {
  if (!isNativeSessionId(sessionId) || collaborationSessionIds().has(sessionId)) throw new Error("请选择原生项目会话");
  const agentType = resolvePersonalAgentType(project.botId, sessionId.split(":")[1]);
  const session = await getNativeRuntimeService().get(sessionId, { limit, view: "core" });
  if (!session.cwd || !isPathInPersonalAgentProject(project.path, await realpath(session.cwd))) {
    throw new Error("目标会话不属于已授权的项目目录");
  }
  resolvePersonalAgentType(project.botId, agentType);
  return session;
}

export async function inspectPersonalAgentSession(project: ProjectAccess, sessionId: string) {
  const session = await getProjectSession(project, sessionId, 12);
  return {
    id: session.id, title: session.title, status: session.status, updated: session.updated,
    messages: session.messages.filter(message => message.role === "assistant" && message.content)
      .slice(-3).map(message => message.content.slice(0, 1200)),
  };
}

function loadJob(id: string): SavedJob | undefined {
  const row = personalAgentDatabase().prepare("SELECT payload FROM personal_agent_jobs WHERE id = ?").get(id) as { payload: string } | undefined;
  return row && JSON.parse(row.payload) as SavedJob;
}

function updateJob(job: SavedJob, changes: Partial<PersonalAgentJob>): SavedJob {
  const updated = { ...job, ...changes, updatedAt: Date.now() };
  const response = personalAgentDatabase().prepare("UPDATE personal_agent_jobs SET payload = ?, updated_at = ? WHERE id = ? AND payload = ?")
    .run(JSON.stringify(updated), updated.updatedAt, job.id, JSON.stringify(job));
  return response.changes ? updated : loadJob(job.id) ?? job;
}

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

async function refreshJob(job: SavedJob): Promise<PersonalAgentJob> {
  const { id, projectId, task, sessionId } = job;
  if (finalStates.has(job.status)) return job;
  const stale = Date.now() - job.updatedAt > 120_000;
  if (!sessionId) return stale
    ? updateJob(job, { status: "needs_review", result: "派发未确认，请检查项目会话后再重试。" })
    : job;
  try {
    const snapshot = await getNativeRuntimeService().messageSnapshot(sessionId, id);
    const events = snapshot.events.map(item => item.event);
    const settled = settledPersonalAgentJob(events);
    if (settled) return updateJob(job, settled);
    if (snapshot.item?.status === "cancelled") return updateJob(job, { status: "cancelled" });
    if (snapshot.item?.status === "failed" || snapshot.item?.status === "completed") {
      return updateJob(job, { status: "needs_review", result: snapshot.item.lastReason || "任务已结束，请打开执行会话确认结果。" });
    }
    const resolved = new Set(events.flatMap(event => event.type === "approval_resolved" ? [event.questionId] : []));
    const waiting = events.some(event => event.type === "ask_user" && !resolved.has(event.questionId));
    const status = snapshot.runStatus === "active"
      ? waiting ? "waiting_for_human" : "running"
      : snapshot.item ? "queued" : job.status;
    if (!snapshot.item && stale) return updateJob(job, { status: "needs_review", result: "运行回执暂不可用，请核对原会话。" });
    return { id, projectId, task, sessionId, status };
  } catch (error) {
    return { ...job, result: "暂时无法读取执行状态：" + (error instanceof Error ? error.message : String(error)) };
  }
}

export async function personalAgentJobs(botId = PERSONAL_AGENT_SESSION_ID, sourceSessionId?: string, request?: Request, visibleProjects?: readonly PersonalAgentProject[]): Promise<PersonalAgentJob[]> {
  if (cloudModeEnabled() && request) return cloudPersonalAgentJobs(requestPrincipal(request).userId, botId, sourceSessionId);
  if (sourceSessionId && personalAgentBotForSession(sourceSessionId) !== botId) throw new Error("Bot 会话身份不匹配");
  const projects = visibleProjects ?? await personalAgentProjects();
  const projectIds = new Map(projects.map(project => [project.id, project.id]));
  for (const project of projects) {
    const alias = workspaceProjectId(project.path);
    if (!projectIds.has(alias)) projectIds.set(alias, project.id);
  }
  if (!projectIds.size) return [];
  const db = personalAgentDatabase();
  const bind = sourceSessionId ? [botId, sourceSessionId] : [botId];
  const rows = db.prepare(`SELECT payload FROM personal_agent_jobs WHERE bot_id = ?${sourceSessionId ? " AND source_session_id = ?" : ""} ORDER BY updated_at DESC LIMIT 24`)
    .all(...bind) as { payload: string }[];
  const scheduled = personalAgentScheduledJobs(botId, projectIds, sourceSessionId, request);
  const jobs = [...rows.map(row => JSON.parse(row.payload) as SavedJob).filter(job => projectIds.has(job.projectId)), ...scheduled];
  return Promise.all(jobs.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 24).map(async job => {
    const result = job.id.startsWith("todo-") ? job : await refreshJob(job);
    return { ...result, projectId: projectIds.get(job.projectId) ?? job.projectId };
  }));
}

function personalAgentScheduledJobs(botId: string, projectIds: ReadonlyMap<string, string>, sourceSessionId?: string, request?: Request): SavedJob[] {
  const owner = request ? requestPrincipal(request).userId : anonymousPrincipal().userId;
  const sources = new Set(sourceSessionId ? [sourceSessionId] : listPersonalAgentConversations(readPersonalAgentBot(botId)).map(session => session.id));
  return todoServices().uow.run(tx => {
    const tasks = new Map(tx.todo_tasks.list(owner).filter(task => task.kind === "scheduled" && projectIds.has(task.projectId ?? "")
      && task.sourceSessionRef && sources.has(task.sourceSessionRef)).map(task => [task.id, task]));
    return tx.todo_executions.list(owner).flatMap(execution => {
      const task = tasks.get(execution.taskId);
      if (!task?.projectId) return [];
      const status = execution.status === "succeeded" ? "completed" : execution.status === "missed" || execution.status === "skipped" ? "needs_review" : execution.status;
      return [{
        id: "todo-" + execution.id, projectId: task.projectId, task: "定时 · " + task.title, sessionId: execution.sessionId,
        status, result: execution.error || execution.summary, updatedAt: execution.finishedAt ?? execution.scheduledAt,
      }];
    });
  });
}

export async function personalAgentDirectory(request?: Request): Promise<PersonalAgentDirectory> {
  const isCloud = Boolean(request && cloudModeEnabled());
  const [projects, skills] = await Promise.all([isCloud ? [] : personalAgentProjects(), personalAgentSkillNames()]);
  const devices = request && isCloud
    ? (await workspaceCloudDevices(requestPrincipal(request).userId)).map(({ id, name, online }) => ({ id, name, online }))
    : undefined;
  return { bots: listPersonalAgentBots(), projects, skills, devices };
}

export async function personalAgentOverview(botId = PERSONAL_AGENT_SESSION_ID, sourceSessionId?: string, request?: Request): Promise<PersonalAgentOverview> {
  const bot = readPersonalAgentBot(botId);
  const isCloud = Boolean(request && cloudModeEnabled());
  const [projects, skills] = await Promise.all([isCloud ? [] : personalAgentProjects(), personalAgentSkillNames()]);
  const jobs = await personalAgentJobs(botId, sourceSessionId, request, projects);
  const devices = request && isCloud
    ? (await workspaceCloudDevices(requestPrincipal(request).userId)).map(({ id, name, online }) => ({ id, name, online }))
    : undefined;
  return { bot, profile: readPersonalAgentProfile(botId), conversations: listPersonalAgentConversations(bot), projects, skills, jobs, devices };
}

export async function dispatchPersonalAgentJob(input: {
  runId: string; projectId: string; sessionId?: string; agentType?: string; task: string; sourceSessionId?: string;
}, signal?: AbortSignal): Promise<PersonalAgentJob> {
  const sourceSessionId = input.sourceSessionId ?? PERSONAL_AGENT_SESSION_ID;
  const botId = personalAgentBotForSession(sourceSessionId);
  const permissionMode = readPersonalAgentProfile(botId).dispatchPermissionMode ?? DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION;
  const project = await resolvePersonalAgentProject(input.projectId, botId);
  const { runId, projectId, sessionId, task } = input;
  const agentType = resolvePersonalAgentType(botId, sessionId ? sessionId.split(":")[1] : input.agentType);
  if (input.agentType && input.agentType !== agentType) throw new Error("选择的 Agent 与原会话的 Agent 不一致");
  const receiptIdentity = { runId, projectId, sessionId, task,
    ...(!sessionId && agentType !== "codex" ? { agentType } : {}),
    ...(sourceSessionId === PERSONAL_AGENT_SESSION_ID ? {} : { sourceSessionId }) };
  const id = "personal-" + createHash("sha256").update(JSON.stringify(receiptIdentity)).digest("hex");
  const job: SavedJob = { id, projectId: input.projectId, task: input.task, status: "pending", updatedAt: Date.now() };
  const receipt = personalAgentDatabase().prepare("INSERT OR IGNORE INTO personal_agent_jobs (id, payload, updated_at, bot_id, source_session_id) VALUES (?, ?, ?, ?, ?)")
    .run(id, JSON.stringify(job), job.updatedAt, botId, sourceSessionId);
  if (!receipt.changes) return refreshJob(loadJob(id)!);

  const runtime = getNativeRuntimeService();
  let current = job;
  try {
    signal?.throwIfAborted();
    let sessionId = input.sessionId;
    if (sessionId) {
      const session = await getProjectSession(project, sessionId, 1);
      if (session.readOnly || session.occupancy === "owned-externally" || normalizeToolPermissionMode(session.permissionMode) !== permissionMode) {
        throw new Error("该会话当前不可安全接续，请新开项目会话，或在原会话检查授权设置");
      }
    } else {
      const session = await runtime.create({ agentType, cwd: project.path,
        ...(project.id.startsWith(workspaceProjectPrefix) ? {} : { projectId: project.id }),
        title: readPersonalAgentBot(botId).name + " · " + input.task.slice(0, 48) });
      sessionId = session.id;
      current = updateJob(current, { sessionId });
      await runtime.setPermissionMode(sessionId, permissionMode);
    }
    if (current.sessionId !== sessionId) current = updateJob(current, { sessionId });
    signal?.throwIfAborted();
    if ((await resolvePersonalAgentProject(project.id, botId)).path !== project.path) throw new Error("项目目录已变更");
    resolvePersonalAgentType(botId, agentType);
    if ((readPersonalAgentProfile(botId).dispatchPermissionMode ?? DEFAULT_PERSONAL_AGENT_DISPATCH_PERMISSION) !== permissionMode) throw new Error("Bot 派发权限已变更，请重新派发");
  } catch (error) {
    return updateJob(current, { status: "failed", result: error instanceof Error ? error.message : String(error) });
  }
  try {
    const queued = await runtime.enqueueMessage(current.sessionId!, { sourceMessageId: id, content: input.task });
    return updateJob(current, { status: queued.started ? "running" : "queued" });
  } catch {
    // The request can fail after the broker durably accepts it. Keep the source
    // identity for reconciliation instead of issuing another dispatch.
    return { ...current, result: "正在核对原生队列是否已接收此任务。" };
  }
}
