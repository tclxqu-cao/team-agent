import { expect, it } from "vitest";
import type { ChatMessage } from "../../stores/agentStore";
import { personalAgentDispatchTarget, presentPersonalAgentDispatches, readPersonalAgentDelegationReceipt, readPersonalAgentDispatchReceipt } from "./personal-agent-dispatch";

const dispatch: NonNullable<ChatMessage["toolCalls"]>[number] = {
  id: "dispatch-1", name: "personal_agent_dispatch", arguments: {},
  result: JSON.stringify({ id: "receipt-1", projectId: "project", sessionId: "runtime:codex:thread", status: "running" }),
};

function assistant(id: string, content: string, toolCalls?: ChatMessage["toolCalls"]): ChatMessage {
  return { id, role: "assistant", content, toolCalls };
}

const recap = "## 派发回执\n\n- **目标项目**：项目\n- **新执行会话**：`runtime:codex:thread`\n- **任务 ID**：`receipt-1`\n- **当前状态**：执行中";

it("shows one matching receipt and retains the Bot's additional explanation", () => {
  const original = [assistant("tool", "", [dispatch]), assistant("duplicate", "", [{ ...dispatch, id: "other-call" }]),
    assistant("answer", `已派发。\n\n${recap}\n\n另有一项待确认。`)];
  expect(presentPersonalAgentDispatches(original)).toEqual([original[0], assistant("answer", "已派发。\n\n另有一项待确认。")]);
  expect(original[2]!.content).toContain(recap);
});

it("keeps a recap when its receipt is unavailable and preserves unrelated lists", () => {
  const unrelated = assistant("answer", recap.replace("`receipt-1`", "`receipt-other`"));
  const mixed = assistant("mixed", recap + "\n- **验收条件**：核对文件");
  expect(presentPersonalAgentDispatches([unrelated])).toEqual([unrelated]);
  const original = [assistant("tool", "", [dispatch]), unrelated, mixed];
  expect(presentPersonalAgentDispatches(original)).toEqual(original);
});


it("opens the persisted session even when its project is absent from the current directory", () => {
  const receipt = readPersonalAgentDispatchReceipt(dispatch)!;
  expect(personalAgentDispatchTarget(receipt)).toEqual({
    id: "runtime:codex:thread", agentType: "codex", projectId: "project", title: "执行会话", cwd: "",
  });
});

it("renders Bot-to-Bot receipts from both built-in and native MCP calls", () => {
  const receipt = { botId: "peer", botName: "评审 Bot", sessionId: "personal-agent:delegated-" + "a".repeat(64) };
  expect(readPersonalAgentDelegationReceipt({ ...dispatch, name: "bot_delegate", result: JSON.stringify(receipt) })).toEqual(receipt);
  expect(readPersonalAgentDelegationReceipt({ ...dispatch, name: "agentroam-todo:bot_delegate",
    result: JSON.stringify({ content: [{ type: "text", text: JSON.stringify(receipt) }] }) })).toEqual(receipt);
});
