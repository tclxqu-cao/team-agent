import { expect, it } from "vitest";
import type { AgentEvent, Message } from "@agent/core";
import { isVisibleCustomerAgentHistoryMessage, paginateCustomerAgentHistory } from "./session-history-source";

it("reads the last real user turn and includes only the status of its dispatched child", () => {
  const messages: Message[] = [
    { role: "user", content: "Earlier turn" },
    { role: "assistant", content: "Earlier answer" },
    { role: "user", content: "Dispatch a task" },
    { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "dispatch_agent", arguments: {} }] },
    { role: "tool", toolCallId: "call-1", content: JSON.stringify({ subSessionId: "child-1", agentName: "Helper", status: "running" }) },
    { role: "user", content: "Child output", name: "__mailbox__" },
    { role: "assistant", content: "Parent summary" },
  ];
  const events: AgentEvent[] = [
    { type: "agent_done", subSessionId: "other-child", agentName: "Other", status: "completed", summary: "Other output" },
    { type: "agent_done", subSessionId: "child-1", agentName: "Helper", status: "completed", summary: "Child output" },
  ];
  const page = paginateCustomerAgentHistory(messages.filter(isVisibleCustomerAgentHistoryMessage), events, { limit: 1 });
  expect(page.messages[0].content).toBe("Dispatch a task");
  expect(page.messages.at(-1)?.content).toBe("Parent summary");
  expect(page.messages.every(message => message.name !== "__mailbox__")).toBe(true);
  expect(page.events).toEqual([{ type: "agent_done", subSessionId: "child-1", agentName: "Helper", status: "completed" }]);
});
