import { expect, it } from "vitest";
import type { ChatMessage } from "../../stores/agentStore";
import { customerAgentDispatchNotice, presentCustomerAgentDispatches } from "./customer-agent-dispatch";
import { restoreSessionHistoryPage } from "../session-history/session-history";

type ToolCall = NonNullable<ChatMessage["toolCalls"]>[number];
const liveCall: ToolCall = {
  id: "live", name: "dispatch_agent", arguments: {
    agentName: "执行助手", subSessionId: "child-1", subAgentProgress: "子会话的过程",
  },
};
const savedCall = { id: "saved", name: "dispatch_agent", arguments: { agentName: "执行助手" } };
const receipt = JSON.stringify({ agentName: "执行助手", subSessionId: "child-1", status: "running" });
const assistant = (id: string, toolCalls: ToolCall[]): ChatMessage => ({ id, role: "assistant", content: "", toolCalls });
const final: ChatMessage = { id: "final", role: "assistant", content: "主会话的汇总" };

it("shows one running receipt per child and preserves the parent answer and tools", () => {
  const raw: ChatMessage[] = [
    assistant("live", [liveCall]),
    assistant("duplicate", [{ ...savedCall, result: receipt }]),
    assistant("wait", [{ id: "wait", name: "wait_agent", arguments: { subSessionId: "child-1" }, result: "子会话正文" }]),
    { id: "mail", role: "user", name: "__mailbox__", content: "子会话正文" },
    assistant("another", [{ ...liveCall, id: "new", arguments: { agentName: "执行助手", subSessionId: "child-2" } }]),
    assistant("command", [{ id: "bash", name: "bash", arguments: {} }]),
    final,
  ];
  const visible = presentCustomerAgentDispatches(raw);
  expect(visible.map(message => message.id)).toEqual(["live", "another", "command", "final"]);
  expect(visible[0].toolCalls?.map(customerAgentDispatchNotice)).toEqual([
    { agentName: "执行助手", subSessionId: "child-1", status: "running" },
  ]);
  expect(raw[3].content).toBe("子会话正文");
});

it.each(["completed", "failed"] as const)("restores a %s dispatch from the child event after refresh", status => {
  const messages = restoreSessionHistoryPage({
    agentType: "customer-agent",
    messages: [
      { role: "user", content: "请派发" },
      { role: "assistant", toolCalls: [savedCall] },
      { role: "tool", toolCallId: savedCall.id, content: receipt },
      { role: "user", name: "__mailbox__", content: "子会话详细结果" },
      { role: "assistant", content: final.content },
    ],
    events: [{ type: "agent_done", subSessionId: "child-1", status }],
  });
  const visible = presentCustomerAgentDispatches(messages);
  expect(visible).toHaveLength(3);
  expect(customerAgentDispatchNotice(visible[1].toolCalls![0])).toEqual({
    subSessionId: "child-1", agentName: "执行助手", status,
  });
  expect(visible[2].content).toBe(final.content);
});

it("keeps a failed launch as a receipt without a child link", () => {
  const call = { ...liveCall, name: "spawn_agent", arguments: { name: "临时助手" }, isError: true, result: "invalid" };
  expect(customerAgentDispatchNotice(call)).toEqual({ agentName: "临时助手", status: "failed" });
});
