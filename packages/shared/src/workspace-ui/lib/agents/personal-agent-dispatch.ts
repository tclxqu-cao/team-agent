import {
  isNativeAgentType,
  type MonitoredSession,
} from "@agent/core/browser";
import type { PersonalAgentDirectory, PersonalAgentJob } from "../../../contracts/personal-agent";
import type { ChatMessage } from "../../stores/agentStore";

type ToolCall = NonNullable<ChatMessage["toolCalls"]>[number];

type DispatchReceipt = Pick<PersonalAgentJob, "id" | "projectId" | "deviceId"> & { sessionId: string };

export function readPersonalAgentDelegationReceipt(tool: ToolCall): { botId: string; botName: string; sessionId: string } | null {
  if (!["personal_agent_delegate", "bot_delegate", "agentroam-todo:bot_delegate", "agentroam:bot_delegate", "agentroam-todo_bot_delegate"].includes(tool.name)
    || tool.isError || !tool.result) return null;
  try {
    const result = JSON.parse(tool.result);
    if (result?.isError) return null;
    const text = Array.isArray(result?.content) && result.content.find((item: { type?: unknown } | null) => item?.type === "text")?.text;
    const { botId, botName, sessionId } = typeof text === "string" ? JSON.parse(text) : result;
    if (typeof botId === "string" && botId.length > 0 && botId.length <= 200
      && typeof botName === "string" && botName.length > 0 && botName.length <= 80
      && typeof sessionId === "string" && /^personal-agent:delegated-[0-9a-f]{64}$/.test(sessionId)) {
      return { botId, botName, sessionId };
    }
  } catch { /* Incomplete tool responses remain in the trace. */ }
  return null;
}

export function readPersonalAgentDispatchReceipt(tool: ToolCall): DispatchReceipt | null {
  if (tool.name !== "personal_agent_dispatch" || tool.isError || !tool.result) return null;
  try {
    const receipt = JSON.parse(tool.result);
    if (typeof receipt?.id === "string" && receipt.id && typeof receipt.projectId === "string" && receipt.projectId.length <= 400
      && typeof receipt.sessionId === "string" && receipt.sessionId.length <= 400 && receipt.sessionId.startsWith("runtime:")
      && isNativeAgentType(receipt.sessionId.split(":")[1])
      && (receipt.deviceId === undefined || typeof receipt.deviceId === "string" && receipt.deviceId.length <= 100) && ["queued", "running", "waiting_for_human", "completed"].includes(receipt.status)) return receipt;
  } catch { /* An unfinished or invalid tool response remains visible in the trace. */ }
  return null;
}

export function personalAgentDispatchTarget(receipt: DispatchReceipt, project?: PersonalAgentDirectory["projects"][number]): MonitoredSession | null {
  const agentType = receipt.sessionId.split(":")[1];
  if (!isNativeAgentType(agentType)) return null;
  return { id: receipt.sessionId, agentType, title: project?.name.slice(0, 100) || "执行会话",
    cwd: project?.path ?? "", projectId: receipt.projectId };
}

function withoutReceiptRecap(content: string, receiptIds: ReadonlySet<string>): string {
  const paragraphs = content.split(/\r?\n[ \t]*\r?\n/);
  for (let index = 0; index < paragraphs.length - 1; index += 1) {
    if (!/^#{1,6}\s+派发回执\s*$/.test(paragraphs[index]!.trim())) continue;
    const fields = paragraphs[index + 1]!.trim().split(/\r?\n/);
    if (!fields.every(line => /^[-*]\s+\*\*(?:任务|目标项目|(?:新)?执行会话|任务 ID|回执 ID|当前状态)\*\*[：:]/.test(line))) continue;
    const receipt = fields.find(line => /\*\*(?:任务|回执) ID\*\*[：:]/.test(line))?.match(/`([^`]+)`/)?.[1];
    if (receipt && receiptIds.has(receipt)) return [...paragraphs.slice(0, index), ...paragraphs.slice(index + 2)].join("\n\n").trim();
  }
  return content;
}

/** Keep the receipt card and any extra prose the Bot provided about the task. */
export function presentPersonalAgentDispatches(messages: ChatMessage[]): ChatMessage[] {
  const delegationId = (tool: ToolCall) => readPersonalAgentDelegationReceipt(tool)?.sessionId;
  const hasDelegation = messages.some(message => message.toolCalls?.some(delegationId));
  const receiptIds = new Set(messages.flatMap(message => (message.toolCalls ?? []).flatMap(tool => {
    const receipt = readPersonalAgentDispatchReceipt(tool);
    return receipt ? [receipt.id] : [];
  })));
  if (!receiptIds.size && !hasDelegation) return messages;

  const shown = new Set<string>();
  return messages.flatMap(message => {
    const toolCalls = message.toolCalls?.filter(tool => {
      const id = readPersonalAgentDispatchReceipt(tool)?.id ?? delegationId(tool);
      if (!id) return true;
      if (shown.has(id)) return false;
      shown.add(id);
      return true;
    });
    const content = message.role === "assistant" ? withoutReceiptRecap(message.content, receiptIds) : message.content;
    if (content === message.content && toolCalls?.length === message.toolCalls?.length) return [message];
    if (!content && !toolCalls?.length && !message.presentation && !message.askUser && !message.widget) return [];
    return [{ ...message, content, toolCalls }];
  });
}
