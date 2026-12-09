import { isCustomerAgentDispatchTool, readCustomerAgentDispatchResult } from "../../../shared/src/contracts/customer-agent-dispatch";
import type { ChatMessage } from "../stores/agentStore";

type ToolCall = NonNullable<ChatMessage["toolCalls"]>[number];
type DispatchStatus = "running" | "completed" | "failed";

export function customerAgentDispatchNotice(tool: ToolCall): {
  subSessionId?: string;
  agentName: string;
  status: DispatchStatus;
} | undefined {
  if (!isCustomerAgentDispatchTool(tool.name)) return undefined;
  const { agentName, name, subSessionId, subAgentStatus } = tool.arguments;
  if (typeof subSessionId === "string" && subSessionId) {
    return {
      subSessionId,
      agentName: typeof agentName === "string" && agentName.trim() ? agentName : "子 Agent",
      status: subAgentStatus === "completed" || subAgentStatus === "failed" ? subAgentStatus : "running",
    };
  }
  const receipt = readCustomerAgentDispatchResult(tool.result);
  if (receipt) return receipt;
  if (tool.isError) {
    const label = tool.name === "spawn_agent" ? name : agentName;
    return { agentName: typeof label === "string" && label.trim() ? label : "子 Agent", status: "failed" };
  }
}

export function restoreCustomerAgentDispatches(messages: ChatMessage[], events: readonly {
  type?: string; subSessionId?: string; status?: string;
}[]): ChatMessage[] {
  const finished = new Map<string, "completed" | "failed">();
  for (const event of events) {
    if (event.type === "agent_done" && event.subSessionId && (event.status === "completed" || event.status === "failed")) {
      finished.set(event.subSessionId, event.status);
    }
  }
  return messages.map(message => message.toolCalls?.some(call => isCustomerAgentDispatchTool(call.name))
    ? { ...message, toolCalls: message.toolCalls.map(call => {
      const dispatch = customerAgentDispatchNotice(call);
      if (!dispatch?.subSessionId) return call;
      const { agentName, subSessionId, status } = dispatch;
      return {
        ...call,
        arguments: { ...call.arguments, agentName, subSessionId, subAgentStatus: finished.get(subSessionId) ?? status },
      };
    }) } : message);
}

export function presentCustomerAgentDispatches(messages: ChatMessage[]): ChatMessage[] {
  const receipts = new Map<string, { tool: ToolCall; status: DispatchStatus }>();
  for (const message of messages) {
    for (const tool of message.toolCalls ?? []) {
      const dispatch = customerAgentDispatchNotice(tool);
      if (!dispatch?.subSessionId) continue;
      const existing = receipts.get(dispatch.subSessionId);
      if (!existing || (existing.status === "running" && dispatch.status !== "running")) {
        receipts.set(dispatch.subSessionId, { tool, status: dispatch.status });
      }
    }
  }
  return messages.flatMap(message => {
    if (message.name === "__mailbox__") return [];
    const toolCalls = message.toolCalls?.filter(tool => {
      if (tool.name === "wait_agent") return false;
      if (!isCustomerAgentDispatchTool(tool.name)) return true;
      const dispatch = customerAgentDispatchNotice(tool);
      return dispatch?.subSessionId ? receipts.get(dispatch.subSessionId)?.tool === tool : Boolean(dispatch);
    });
    if (toolCalls?.length === message.toolCalls?.length) return [message];
    if (!message.content && !toolCalls?.length && !message.presentation && !message.askUser && !message.widget) return [];
    return [{ ...message, toolCalls }];
  });
}
