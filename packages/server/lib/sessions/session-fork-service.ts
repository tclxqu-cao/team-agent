import { randomUUID } from "node:crypto";
import { sessionHistoryMessageId, type ISessionStore, type Session, type SessionForkPoint } from "@agent/core";
import { isPersonalAgentSessionId } from "@agent/shared/contracts/personal-agent";
import { insertPersonalAgentFork } from "../personal-agent/personal-agent-store";
import { completedForkMessageIndex, RuntimeSessionError, type UnifiedSessionSummary } from "@agent/native-runtime";

export async function forkCustomerSession(
  store: ISessionStore,
  id: string,
  point: SessionForkPoint,
  isRunning: boolean,
): Promise<UnifiedSessionSummary> {
  if (!point.messageId) throw new RuntimeSessionError("Customer Agent Fork 需要消息 ID", "INVALID_SESSION_ID");
  const source = await store.get(id);
  if (!source) throw new RuntimeSessionError("会话不存在", "SESSION_NOT_FOUND");
  let ordinal = 0;
  const messages = source.messages.map((message) => ({
    ...message,
    ...((message.role === "user" || message.role === "assistant")
      ? { historyId: sessionHistoryMessageId(ordinal++, message) }
      : {}),
  }));
  const end = completedForkMessageIndex(messages, point.messageId, isRunning || source.status === "failed" || source.status === "aborted");
  const now = new Date().toISOString();
  const transcript = structuredClone(source.messages.slice(0, end + 1));
  const isBot = isPersonalAgentSessionId(id);
  let forked: Session;
  if (isBot) {
    forked = insertPersonalAgentFork(source, transcript, now);
  } else {
    forked = await store.create({
      id: randomUUID(),
      projectId: source.projectId,
      title: `${source.title}（副本）`,
      status: "idle",
      messages: [],
      events: [],
      metadata: { permissionMode: source.metadata.permissionMode, forkedFrom: id },
      created: now,
      updated: now,
    });
    try {
      await store.replaceMessages(forked.id, transcript);
    } catch (error) {
      await store.delete(forked.id).catch(() => undefined);
      throw error;
    }
  }
  return {
    id: forked.id,
    nativeSessionId: forked.id,
    agentType: "customer-agent",
    projectId: forked.projectId,
    title: forked.title,
    cwd: "",
    status: "idle",
    occupancy: "available",
    sourceLabel: "Customer Agent",
    canResume: true,
    canDelete: !isBot,
    created: forked.created,
    updated: forked.updated,
  };
}
