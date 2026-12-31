import { expect, it } from "vitest";
import { createAgentStore } from "../../stores/agentStore";
import { applySessionOutput } from "./apply-session-output";
import { CONTEXT_COMPACTION_PROGRESS_ID } from "./native-runtime-progress";

it("appends streaming text only to the owning session", () => {
  const actions = createAgentStore().getState();
  const chunk = { type: "text_chunk", text: "hello", turnId: "turn", itemId: "item" };
  expect(applySessionOutput(chunk, "one", "codex", actions)).toBe("thinking");
  applySessionOutput({ ...chunk, text: " world" }, "one", "codex", actions);
  expect(actions.getMessagesForSession("one").map(message => message.content)).toEqual(["hello world"]);
  expect(actions.getMessagesForSession("two")).toEqual([]);
});

it("does not append a replay to an item already hydrated from native history", () => {
  const actions = createAgentStore().getState();
  const id = "codex-trace:turn:agent:item";
  actions.setMessages([{
    id, role: "assistant", content: "complete", timestamp: 1, presentation: { nativeMessageId: id },
  }], "one");
  applySessionOutput({ type: "text_chunk", text: "plete", turnId: "turn", itemId: "item" }, "one", "codex", actions);
  expect(actions.getMessagesForSession("one").map(message => message.content)).toEqual(["complete"]);
});

it("keeps a single compaction checkpoint when a completion is repeated", () => {
  const actions = createAgentStore().getState();
  const event = {
    type: "runtime_progress", progressId: CONTEXT_COMPACTION_PROGRESS_ID, phase: "status",
    label: "compacted", status: "completed", itemId: "item",
  } as const;
  applySessionOutput(event, "one", "codex", actions);
  applySessionOutput(event, "one", "codex", actions);
  expect(actions.getMessagesForSession("one")).toMatchObject([{ isCompactionSummary: true, content: "compacted" }]);
  expect(applySessionOutput({ type: "runtime_progress" }, "one", "codex", actions)).toBeUndefined();
});
