import { workspaceCloudDevices, cloudModeEnabled } from "../cloud-device-runtime";
import { cloudPersonalAgentJobs } from "../cloud-personal-agent-tools";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, relative, isAbsolute, sep } from "node:path";
import { HostPathPolicy, isNativeAgentType, NATIVE_AGENT_TYPES, type NativeAgentType } from "@agent/core";
import type { AgentWorkspace } from "@agent/native-runtime";
import { PERSONAL_AGENT_SESSION_ID, type PersonalAgentDirectory, type PersonalAgentJob, type PersonalAgentOverview, type PersonalAgentProfile } from "@agent/shared/contracts/personal-agent";
import { businessCatalog } from "../settings/business-catalog";
import { collaborationSessionIds } from "../collaboration/visibility";
import { getNativeRuntimeService, isNativeSessionId } from "../native-runtime/native-runtime-service";
import { PersonalAgentJobService, type PersonalAgentDispatch, type PersonalAgentJobRecord, type PersonalAgentProjectAccess } from "./personal-agent-jobs";
import { removedWorkspaceStore } from "../file-workspace/removed-workspace-store";
import { insertPersonalAgentBot, listPersonalAgentBots, listPersonalAgentConversations, personalAgentBotForSession, personalAgentJobRepository, personalAgentProjectStore, personalAgentTypes, readPersonalAgentBot, readPersonalAgentProfile, updatePersonalAgentProfile } from "./personal-agent-store";
import { todoServices } from "../todo/todo-service";
import { anonymousPrincipal, requestPrincipal } from "../web-auth/anonymous";
import { botDirectories } from "./bot-local-tools";

export const workspaceProjectPrefix = "workspace-directory-";
type PersonalAgentProject = PersonalAgentDirectory["projects"][number];
export { settledPersonalAgentJob } from "./personal-agent-jobs";
export { readPersonalAgentWatch, rememberPersonalAgentWatch } from "./personal-agent-store";

const jobService = new PersonalAgentJobService({
  jobs: personalAgentJobRepository,
  botForSession: personalAgentBotForSession,
  readBot: readPersonalAgentBot,
  readProfile: readPersonalAgentProfile,
  resolveProject: resolvePersonalAgentProject,
  resolveAgentType: resolvePersonalAgentType,
  readProjectSession: (project, sessionId) => getProjectSession(project, sessionId, 1),
  getRuntime: getNativeRuntimeService,
});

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
    personalAgentProjectStore().list(),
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
  if (profile.localTools?.read || profile.localTools?.write) botDirectories(profile);
  return updatePersonalAgentProfile(botId, profile, previous);
}

export async function createPersonalAgentBot(profile: PersonalAgentProfile) {
  if (profile.localTools?.read || profile.localTools?.write) botDirectories(profile);
  return insertPersonalAgentBot(profile);
}

export async function resolvePersonalAgentProject(projectId: string, botId = PERSONAL_AGENT_SESSION_ID): Promise<PersonalAgentProjectAccess> {
  const project = await personalAgentProjectStore().get(projectId);
  if (project?.description?.trim() && !project.id.startsWith("collaboration-")) {
    const policy = HostPathPolicy.fromEnvironment(process.env.AGENT_WEB_ROOTS, homedir());
    return {
      id: project.id, name: project.name, path: policy.assertDirectory(project.description), botId,
      runtimeProjectId: project.id.startsWith(workspaceProjectPrefix) ? undefined : project.id,
    };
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

async function getProjectSession(project: PersonalAgentProjectAccess, sessionId: string, limit: number) {
  if (!isNativeSessionId(sessionId) || collaborationSessionIds().has(sessionId)) throw new Error("请选择原生项目会话");
  const agentType = resolvePersonalAgentType(project.botId, sessionId.split(":")[1]);
  const session = await getNativeRuntimeService().get(sessionId, { limit, view: "core" });
  if (!session.cwd || !isPathInPersonalAgentProject(project.path, await realpath(session.cwd))) {
    throw new Error("目标会话不属于已授权的项目目录");
  }
  resolvePersonalAgentType(project.botId, agentType);
  return session;
}

export async function inspectPersonalAgentSession(project: PersonalAgentProjectAccess, sessionId: string) {
  const session = await getProjectSession(project, sessionId, 12);
  return {
    id: session.id, title: session.title, status: session.status, updated: session.updated,
    messages: session.messages.filter(message => message.role === "assistant" && message.content)
      .slice(-3).map(message => message.content.slice(0, 1200)),
  };
}

export async function personalAgentJobs(botId = PERSONAL_AGENT_SESSION_ID, sourceSessionId?: string, visibleProjects?: readonly PersonalAgentProject[]): Promise<PersonalAgentJob[]> {
  if (sourceSessionId && personalAgentBotForSession(sourceSessionId) !== botId) throw new Error("Bot 会话身份不匹配");
  const projects = visibleProjects ?? await personalAgentProjects();
  const projectIds = new Map(projects.map(project => [project.id, project.id]));
  for (const project of projects) {
    const alias = workspaceProjectId(project.path);
    if (!projectIds.has(alias)) projectIds.set(alias, project.id);
  }
  if (!projectIds.size) return [];
  const persisted = personalAgentJobRepository.list(botId, sourceSessionId, 24).filter(job => projectIds.has(job.projectId));
  const scheduled = personalAgentScheduledJobs(botId, projectIds, sourceSessionId);
  const jobs = [...persisted, ...scheduled];
  return Promise.all(jobs.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 24).map(async job => {
    const result = job.id.startsWith("todo-") ? job : await jobService.refresh(job);
    return { ...result, projectId: projectIds.get(job.projectId) ?? job.projectId };
  }));
}

function personalAgentScheduledJobs(botId: string, projectIds: ReadonlyMap<string, string>, sourceSessionId?: string): PersonalAgentJobRecord[] {
  const owner = anonymousPrincipal().userId;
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
  const owner = request && isCloud ? requestPrincipal(request).userId : undefined;
  const [jobs, devices] = owner
    ? await Promise.all([
      cloudPersonalAgentJobs(owner, botId, sourceSessionId),
      workspaceCloudDevices(owner).then(devices => devices.map(({ id, name, online }) => ({ id, name, online }))),
    ])
    : [await personalAgentJobs(botId, sourceSessionId, projects), undefined];
  return { bot, profile: readPersonalAgentProfile(botId), conversations: listPersonalAgentConversations(bot), projects, skills, jobs, devices };
}

export function dispatchPersonalAgentJob(input: PersonalAgentDispatch, signal?: AbortSignal): Promise<PersonalAgentJob> {
  return jobService.dispatch(input, signal);
}
