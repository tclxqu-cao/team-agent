import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { getDatabase, HostPathPolicy, normalizeToolPermissionMode, sharedDesktopControl, type SessionHistoryQuery } from "@agent/core";
import { ComputerRelayClient, computerActionSchema, isMutatingComputerAction } from "@agent/computer-use";
import { z } from "zod";
import { collaborationSessionIds } from "./collaboration/visibility";
import { isNativeAgentType } from "../../core/src/shared-kernel/agent-type";
import { getNativeRuntimeService, isNativeSessionId } from "./native-runtime-service";
import { isPathInPersonalAgentProject, personalAgentProjects, resolvePersonalAgentProject, settledPersonalAgentJob, workspaceProjectPrefix } from "./personal-agent";
import { getServerBaseDir } from "./server-data-dir";
import { removedWorkspaceStore } from "./removed-workspace-store";

const id = z.string().min(1).max(400);
const agent = z.custom<Exclude<import("@agent/core").AgentType, "customer-agent">>(isNativeAgentType);
const projectId = id;
const sessionId = id.refine(isNativeSessionId);
const commandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("catalog") }).strict(),
  z.object({ action: z.literal("projects") }).strict(),
  z.object({ action: z.literal("status") }).strict(),
  z.object({ action: z.literal("sessions"), projectId }).strict(),
  z.object({ action: z.literal("history"), projectId, sessionId, before: z.string().min(1).max(1000).optional() }).strict(),
  z.object({ action: z.literal("dispatch"), projectId, sessionId: sessionId.optional(), agentType: agent,
    task: z.string().trim().min(1).max(12_000), requestId: id,
    permissionMode: z.enum(["request-approval", "full-access"]).optional() }).strict(),
  z.object({ action: z.literal("job"), projectId, requestId: id }).strict(),
  z.object({ action: z.literal("computer"), runId: id, input: computerActionSchema }).strict(),
]);

const desktopRuns = new Map<string, { lease: number; revision: string | null; screenshot: boolean; expiry: number }>();
const computer = new ComputerRelayClient();
const nativeProjectPrefix = "native-workspace:";

async function nativeProjectPage(agentType: Exclude<import("@agent/core").AgentType, "customer-agent">, cursor?: string | null) {
  const policy = HostPathPolicy.fromEnvironment(process.env.AGENT_WEB_ROOTS, homedir());
  const page = await getNativeRuntimeService().listWorkspaces(agentType, { limit: 100, cursor });
  const data = removedWorkspaceStore().visible(page.data).flatMap(workspace => {
    const roots = workspace.roots.flatMap(root => {
      try { return [policy.assertDirectory(root)]; } catch { return []; }
    });
    const projectId = nativeProjectPrefix + agentType + ":" + workspace.workspaceId;
    if (!roots.length || projectId.length > 400) return [];
    return [{ id: projectId, name: workspace.name, path: roots[0], roots, agentType,
      workspaceId: workspace.workspaceId, canCreateSession: workspace.canCreateSession !== false }];
  });
  return { ...page, data };
}

async function cloudNodeProject(projectId: string) {
  if (!projectId.startsWith(nativeProjectPrefix)) {
    const project = await resolvePersonalAgentProject(projectId);
    return { ...project, roots: [project.path], workspaceId: null, agentType: null, canCreateSession: true };
  }
  const agentType = projectId.slice(nativeProjectPrefix.length).split(":")[0];
  if (!isNativeAgentType(agentType)) throw new Error("请选择有效的 Agent 目录");
  let cursor: string | null = null;
  do {
    const page = await nativeProjectPage(agentType, cursor);
    const project = page.data.find(candidate => candidate.id === projectId);
    if (project) return project;
    cursor = page.nextCursor;
  } while (cursor);
  throw new Error("目标 Agent 目录目前不可用");
}

export async function loadCloudNodeCatalog() {
  const runtime = getNativeRuntimeService();
  const [health, projects, sessions] = await Promise.all([runtime.health(), personalAgentProjects(), runtime.list()]);
  const agents = health.filter(entry => entry.available).map(entry => entry.agentType);
  const nativePages = await Promise.all(agents.filter(isNativeAgentType).map(type => nativeProjectPage(type).catch(() => null)));
  const nativeProjects = nativePages.flatMap(page => page?.data ?? []);
  const catalogProjects = [...nativeProjects, ...projects.map(project => ({
    ...project, roots: [project.path], agentType: null,
  }))].slice(0, 100);
  const collaboration = collaborationSessionIds();
  return {
    agents,
    projects: catalogProjects.map(project => ({ id: project.id, name: project.name.slice(0, 100),
      ...(project.agentType ? { agentType: project.agentType } : {}) })),
    sessions: sessions.filter(session => session.cwd && !collaboration.has(session.id))
      .sort((a, b) => b.updated.localeCompare(a.updated)).flatMap(session => {
        const project = catalogProjects.find(candidate => (!candidate.agentType || candidate.agentType === session.agentType)
          && candidate.roots.some(root => isPathInPersonalAgentProject(root, session.cwd)));
        if (!project) return [];
        return [{ id: session.id, title: session.title.slice(0, 100), agentType: session.agentType,
          status: session.status, projectId: project.id, updated: session.updated }];
      }).slice(0, 100),
  };
}

async function checkedSession(projectId: string, id: string, query: SessionHistoryQuery = {}) {
  if (collaborationSessionIds().has(id)) throw new Error("请选择原生项目会话");
  const project = await cloudNodeProject(projectId);
  const session = await getNativeRuntimeService().get(id, { limit: 1, ...query, view: "core" });
  const cwd = session.cwd && await realpath(session.cwd);
  if (!cwd || project.agentType && project.agentType !== session.agentType
      || !project.roots.some(root => isPathInPersonalAgentProject(root, cwd))) {
    throw new Error("会话不在该电脑的允许目录内");
  }
  return session;
}

export async function executeCloudNodeCommand(raw: unknown) {
  const command = commandSchema.parse(raw);
  if (command.action === "status") return { connected: true };
  if (command.action === "catalog") return loadCloudNodeCatalog();
  if (command.action === "projects") return personalAgentProjects();
  if (command.action === "sessions") {
    const project = await cloudNodeProject(command.projectId);
    const runtime = getNativeRuntimeService();
    const sessions = project.agentType && project.workspaceId
      ? (await runtime.listWorkspaceSessions(project.agentType, project.workspaceId, { limit: 100 })).data
      : await runtime.list();
    const collaboration = collaborationSessionIds();
    return sessions.filter(session => session.cwd && !collaboration.has(session.id)
      && project.roots.some(root => isPathInPersonalAgentProject(root, session.cwd)))
      .sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 100)
      .map(({ id, title, agentType, status, projectId, updated }) => ({ id, title, agentType, status, projectId, updated }));
  }
  if (command.action === "history") {
    const { id, title, status, updated, messages, history } = await checkedSession(command.projectId, command.sessionId, {
      limit: 15, before: command.before,
    });
    return { id, title, status, updated, before: history?.olderCursor ?? history?.nextCursor ?? null,
      messages: messages.map(({ role, content }) => ({ role, content: content.slice(0, 8_000) })) };
  }
  if (command.action === "computer") {
    return await sharedDesktopControl().execute({ sessionId: command.runId, runId: command.runId, title: "云端 Bot" },
      isMutatingComputerAction(command.input), async lease => {
        const now = Date.now();
        for (const [key, state] of desktopRuns) if (state.expiry <= now) desktopRuns.delete(key);
        const previous = desktopRuns.get(command.runId);
        const state = previous?.lease === lease ? previous : { lease, revision: null, screenshot: false, expiry: 0 };
        if ("revision" in command.input && command.input.revision !== state.revision) throw new Error("先重新观察当前桌面");
        if (("x" in command.input || command.input.action === "drag") && !state.screenshot) throw new Error("先获取当前桌面的截图");
        const result = await computer.execute(command.input);
        if (result.source === "accessibility") state.revision = result.revision;
        else state.screenshot = true;
        state.expiry = now + 300_000;
        desktopRuns.set(command.runId, state);
        return result;
      });
  }
  const runtime = getNativeRuntimeService();
  const db = getDatabase(getServerBaseDir()).db;
  db.exec("CREATE TABLE IF NOT EXISTS cloud_node_dispatches (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, session_id TEXT)");
  if (command.action === "job") {
    const saved = db.prepare("SELECT session_id FROM cloud_node_dispatches WHERE id=?").get(command.requestId) as { session_id: string | null } | undefined;
    if (!saved?.session_id) return { status: "pending" };
    await checkedSession(command.projectId, saved.session_id);
    const snapshot = await runtime.messageSnapshot(saved.session_id, command.requestId);
    const events = snapshot.events.map(item => item.event);
    const settled = settledPersonalAgentJob(events);
    const pending = new Set<string>();
    for (const event of events) {
      if (event.type === "ask_user") pending.add(event.questionId);
      if (event.type === "approval_resolved") pending.delete(event.questionId);
    }
    return { sessionId: saved.session_id, ...(settled ?? {
      status: pending.size ? "waiting_for_human" : snapshot.runStatus === "active" ? "running" : snapshot.item?.status ?? "pending",
    }) };
  }

  const permissionMode = command.permissionMode ?? "request-approval";
  const project = await cloudNodeProject(command.projectId);
  if (project.agentType && project.agentType !== command.agentType) throw new Error("选择的 Agent 与目录不匹配");
  const fingerprint = createHash("sha256").update(JSON.stringify(command)).digest("hex");
  const inserted = db.prepare("INSERT OR IGNORE INTO cloud_node_dispatches VALUES (?, ?, NULL)").run(command.requestId, fingerprint);
  const previous = db.prepare("SELECT fingerprint, session_id FROM cloud_node_dispatches WHERE id=?").get(command.requestId) as { fingerprint: string; session_id: string | null };
  if (previous.fingerprint !== fingerprint) throw new Error("任务标识与原请求不一致");
  let targetId = previous.session_id;
  if (!targetId) {
    if (!inserted.changes) throw new Error("正在核对上次派发，避免重复创建会话");
    try {
      if (command.sessionId) {
        const existing = await checkedSession(command.projectId, command.sessionId);
        if (existing.agentType !== command.agentType || existing.readOnly || existing.occupancy === "owned-externally"
            || normalizeToolPermissionMode(existing.permissionMode) !== permissionMode) {
          throw new Error("目标会话当前不可接续，请在原会话核对权限或新建会话");
        }
        targetId = existing.id;
      } else {
        if (!project.canCreateSession) throw new Error("此目录只支持查看和继续已有会话");
        const projectId = project.workspaceId ?? (project.id.startsWith(workspaceProjectPrefix) ? undefined : project.id);
        const created = await runtime.create({ agentType: command.agentType, cwd: project.path,
          ...(projectId ? { projectId } : {}), title: command.task.slice(0, 48) });
        targetId = created.id;
      }
      db.prepare("UPDATE cloud_node_dispatches SET session_id=? WHERE id=?").run(targetId, command.requestId);
    } catch (error) {
      if (!targetId) db.prepare("DELETE FROM cloud_node_dispatches WHERE id=? AND session_id IS NULL").run(command.requestId);
      throw error;
    }
  }
  const existing = await checkedSession(command.projectId, targetId);
  if (existing.agentType !== command.agentType || existing.readOnly || existing.occupancy === "owned-externally") {
    throw new Error("目标会话当前不可接续");
  }
  if (normalizeToolPermissionMode(existing.permissionMode) !== permissionMode) {
    if (command.sessionId) throw new Error("原会话权限与 Bot 派发设置不一致");
    await runtime.setPermissionMode(targetId, permissionMode);
  }
  const queued = await runtime.enqueueMessage(targetId, { sourceMessageId: command.requestId, content: command.task });
  return { sessionId: targetId, status: queued.started ? "running" : "queued" };
}
