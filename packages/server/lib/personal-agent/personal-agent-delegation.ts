import { createHash } from "node:crypto";
import type { Session } from "@agent/core";
import { PERSONAL_AGENT_SESSION_ID, PERSONAL_AGENT_SESSION_PREFIX, type PersonalAgentBot } from "@agent/shared/contracts/personal-agent";

export interface PersonalAgentDelegationHost {
  start(task: string, sessionId: string): { completion: Promise<void> };
  phase(sessionId: string): "running" | "waiting_for_human" | "idle";
}

export interface PersonalAgentDelegationRepository {
  botForSession(sessionId: string): string;
  readSession(sessionId: string): Promise<Pick<Session, "metadata" | "events"> | null>;
  /** Create the receiving session atomically, or return null for an existing delegation. */
  reserveSession(input: { sessionId: string; sourceSessionId: string; botId: string; title: string }): Pick<PersonalAgentBot, "name"> | null;
}

export async function inspectPersonalAgentDelegation(
  sourceSessionId: string, sessionId: string, host: PersonalAgentDelegationHost, repository: PersonalAgentDelegationRepository,
) {
  const session = await repository.readSession(sessionId);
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
}, host: PersonalAgentDelegationHost, repository: PersonalAgentDelegationRepository) {
  const { runId, sourceSessionId, botId, task } = input;
  if (repository.botForSession(sourceSessionId) !== PERSONAL_AGENT_SESSION_ID || botId === PERSONAL_AGENT_SESSION_ID) {
    throw new Error("仅默认 Bot 可以派发给其他 Bot");
  }
  return dispatchPersonalAgentTask({ requestId: runId, sourceSessionId, botId, task }, host, repository);
}

/** Call after checking whether the source may invoke the receiving Bot. */
export function dispatchPersonalAgentTask(input: {
  requestId: string; sourceSessionId: string; botId: string; task: string;
}, host: PersonalAgentDelegationHost, repository: PersonalAgentDelegationRepository) {
  const { requestId, sourceSessionId, botId, task } = input;
  const sessionId = PERSONAL_AGENT_SESSION_PREFIX + "delegated-" + createHash("sha256").update(JSON.stringify([requestId, sourceSessionId, botId, task])).digest("hex");
  const bot = repository.reserveSession({ sessionId, sourceSessionId, botId, title: task.replace(/\s+/g, " ").slice(0, 64) });
  if (!bot) return inspectPersonalAgentDelegation(sourceSessionId, sessionId, host, repository);
  const { completion } = host.start(task, sessionId);
  void completion.catch(() => { /* The receiving session records its terminal error. */ });
  return { sessionId, botId, botName: bot.name, status: "running" };
}
