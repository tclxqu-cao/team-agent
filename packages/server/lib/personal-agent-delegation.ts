import { createHash } from "node:crypto";
import { SQLiteSessionStore } from "@agent/core";
import { PERSONAL_AGENT_SESSION_ID, PERSONAL_AGENT_SESSION_PREFIX } from "../../shared/src/contracts/personal-agent";
import { personalAgentBotForSession, personalAgentDatabase, readPersonalAgentBot } from "./personal-agent-store";
import { getServerBaseDir } from "./server-data-dir";

export interface PersonalAgentDelegationHost {
  start(task: string, sessionId: string): { completion: Promise<void> };
  phase(sessionId: string): "running" | "waiting_for_human" | "idle";
}

export async function inspectPersonalAgentDelegation(sourceSessionId: string, sessionId: string, host: PersonalAgentDelegationHost) {
  const store = new SQLiteSessionStore(getServerBaseDir());
  const session = await store.get(sessionId);
  if (!session || session.metadata.delegatedByPersonalAgentSession !== sourceSessionId) throw new Error("未找到该派发会话");
  const botId = session.metadata.personalAgentBotId as string;
  const botName = session.metadata.delegatedPersonalAgentName as string;
  const identity = { sessionId, botId, botName };
  const terminal = session.events.find(event => event.type === "done" || event.type === "error" || event.type === "turn_aborted");
  if (terminal?.type === "done" && (terminal.result?.status ?? "completed") === "completed") {
    return { ...identity, status: "completed", result: terminal.finalText?.slice(0, 8000) };
  }
  if (terminal?.type === "turn_aborted" || terminal?.result?.status === "cancelled") return { ...identity, status: "cancelled" };
  if (terminal) return { ...identity, status: "failed", result: terminal.type === "error" ? terminal.message : terminal.result?.reason };
  const phase = host.phase(sessionId);
  return phase === "idle" ? { ...identity, status: "failed", result: "执行已中断，请打开目标会话核对。" }
    : { ...identity, status: phase };
}

export function delegatePersonalAgentTask(input: {
  runId: string; sourceSessionId: string; botId: string; task: string;
}, host: PersonalAgentDelegationHost) {
  const { runId, sourceSessionId, botId, task } = input;
  if (personalAgentBotForSession(sourceSessionId) !== PERSONAL_AGENT_SESSION_ID || botId === PERSONAL_AGENT_SESSION_ID) {
    throw new Error("仅默认 Bot 可以派发给其他 Bot");
  }
  const sessionId = PERSONAL_AGENT_SESSION_PREFIX + "delegated-" + createHash("sha256").update(JSON.stringify([runId, sourceSessionId, botId, task])).digest("hex");
  const db = personalAgentDatabase();
  const store = new SQLiteSessionStore(getServerBaseDir());
  const bot = db.transaction(() => {
    if (db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(sessionId)) return null;
    const target = readPersonalAgentBot(botId);
    const now = new Date().toISOString();
    store.createWithMessages({
      id: sessionId, projectId: "", title: task.replace(/\s+/g, " ").slice(0, 64), status: "idle", created: now, updated: now,
      metadata: { personalAgentBotId: target.id, delegatedByPersonalAgentSession: sourceSessionId, delegatedPersonalAgentName: target.name },
      messages: [], events: [],
    });
    return target;
  }).immediate();
  if (!bot) return inspectPersonalAgentDelegation(sourceSessionId, sessionId, host);
  const { completion } = host.start(task, sessionId);
  void completion.catch(() => { /* The receiving session records its terminal error. */ });
  return { sessionId, botId, botName: bot.name, status: "running" };
}
