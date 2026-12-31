import { describe, expect, it } from "vitest";
import { NATIVE_AGENT_TYPES, type AgentEvent, type Message } from "@agent/core";
import { decodeHarnessHistory } from "../deepseek-harness/deepseek-harness-codec.js";
import { decodeZCodeHistory } from "../zcode/zcode-client.js";
import { mergeProjectionMessages } from "./session-projection.js";

const run = {
  sessionId: "session", runId: "run", nativeSessionId: "native", input: "continue",
  permissionMode: "auto-approval", controller: "web", status: "active", nextSequence: 3,
  createdAt: 1, terminalAt: null, goalId: null,
} as const;
const stream: AgentEvent[] = [
  { type: "text_chunk", text: "early" }, { type: "text_done" }, { type: "text_chunk", text: "later" },
];
const events = stream.map((event, i) => ({ event, sequence: i + 1, runId: run.runId }));

// The broker must apply the same ordering rule to every normalized transcript.
describe.each(NATIVE_AGENT_TYPES)("%s native order", agentType => {
  const active = { ...run, agentType };
  const prompt: Message = { role: "user", content: run.input };
  const guide: Message = { ...prompt, name: "__native_steered:1" };
  const early: Message = { role: "assistant", content: "early", historyId: "1" };
  const later: Message = { role: "assistant", content: "later", historyId: "2" };
  const native = [prompt, early, guide, later];

  it("uses the normalized identity to update an earlier part after another input", () => {
    const history: Message[] = [
      { ...prompt, presentation: { nativeMessageId: "u1" } },
      { ...early, content: "same", presentation: { nativeMessageId: "a1", nativeParentMessageId: "u1" } },
      { ...prompt, presentation: { nativeMessageId: "u2" } },
      { ...later, content: "same", presentation: { nativeMessageId: "a2", nativeParentMessageId: "u2" } },
    ];
    const stream: AgentEvent[] = [
      { type: "text_chunk", text: "same", nativeMessageId: "a2", nativeParentMessageId: "u2", nativeTextOffset: 0 },
      { type: "text_chunk", text: " plus", nativeMessageId: "a1", nativeParentMessageId: "u1", nativeTextOffset: 4 },
    ];
    const replay = stream.map((event, i) => ({ event, sequence: i + 1, runId: run.runId }));
    const merged = mergeProjectionMessages(history, active, replay);
    expect(merged.map(row => [row.presentation?.nativeMessageId, row.content])).toEqual([
      ["u1", "continue"], ["a1", "same plus"], ["u2", "continue"], ["a2", "same"],
    ]);
    expect(mergeProjectionMessages(merged, active, replay)).toEqual(merged);
  });

  it("places an unsaved identified part within its original parent and keeps a separate repeated answer", () => {
    const history: Message[] = [
      { ...prompt, presentation: { nativeMessageId: "u1" } },
      { ...prompt, presentation: { nativeMessageId: "u2" } },
      { ...later, content: "same", presentation: { nativeMessageId: "a2", nativeParentMessageId: "u2" } },
    ];
    const stream: AgentEvent[] = [
      { type: "text_chunk", text: "same", nativeMessageId: "a2", nativeParentMessageId: "u2", nativeTextOffset: 0 },
      { type: "text_chunk", text: "same", nativeMessageId: "a1", nativeParentMessageId: "u1", nativeTextOffset: 0 },
    ];
    const replay = stream.map((event, i) => ({ event, sequence: i + 1, runId: run.runId }));
    const merged = mergeProjectionMessages(history, active, replay);
    expect(merged.map(row => [row.presentation?.nativeMessageId, row.content])).toEqual([
      ["u1", "continue"], ["a1", "same"], ["u2", "continue"], ["a2", "same"],
    ]);
    expect(mergeProjectionMessages(history, active, replay.slice(0, 1))).toEqual(history);
  });

  it("never flushes a newer pending part before its user when an older saved event arrives late", () => {
    const history: Message[] = [
      { ...prompt, presentation: { nativeMessageId: "u1" } },
      { ...early, presentation: { nativeMessageId: "a1", nativeParentMessageId: "u1" } },
      { ...prompt, presentation: { nativeMessageId: "u2" } },
    ];
    const stream: AgentEvent[] = [
      { type: "text_chunk", text: "later", nativeMessageId: "a2", nativeParentMessageId: "u2", nativeTextOffset: 0 },
      { type: "text_chunk", text: "early", nativeMessageId: "a1", nativeParentMessageId: "u1", nativeTextOffset: 0 },
    ];
    const replay = stream.map((event, i) => ({ event, sequence: i + 1, runId: run.runId }));
    expect(mergeProjectionMessages(history, active, replay).map(row => row.presentation?.nativeMessageId)).toEqual([
      "u1", "a1", "u2", "a2",
    ]);
  });

  it("leaves saved rows intact on full and partial replay and only adds the live suffix", () => {
    expect(mergeProjectionMessages(native, active, events)).toEqual(native);
    expect(mergeProjectionMessages(native, active, events.slice(2))).toEqual(native);
    const streaming = mergeProjectionMessages(native.slice(0, 3), active, events);
    expect(streaming.map(row => row.content)).toEqual(native.map(row => row.content));
    expect(mergeProjectionMessages(streaming, active, events)).toEqual(streaming);
  });

  it("does not move fresh output ahead of a saved tool result absent from the replay", () => {
    const call = { id: "check", name: "read", arguments: {} };
    const history: Message[] = [prompt, early, guide,
      { role: "assistant", content: "", toolCalls: [call] },
      { role: "tool", content: "result", toolCallId: call.id }];
    const merged = mergeProjectionMessages(history, active, events);
    expect(merged.slice(0, -1)).toEqual(history);
    expect(merged.at(-1)?.content).toBe("later");
  });

  it("keeps a real repeated prompt and its identical answer in a separate turn", () => {
    const nextTurn = [prompt, early, { ...prompt }];
    expect(mergeProjectionMessages(nextTurn, active, events.slice(0, 1)).map(row => row.content))
      .toEqual([run.input, "early", run.input, "early"]);
  });

  it("keeps a live suffix inside its own turn when a later input is already visible", () => {
    const next: Message = { role: "user", content: "another turn" };
    const merged = mergeProjectionMessages([...native.slice(0, 3), next], active, events);
    expect(merged.map(row => row.content)).toEqual([run.input, "early", run.input, "later", next.content]);
  });

  it("keeps an unrelated next turn outside the replay even without a steer marker", () => {
    const next: Message = { role: "user", content: "new question" };
    const history = [prompt, early, next, { ...later, content: "unrelated" }];
    expect(mergeProjectionMessages(history, active, events).map(row => row.content))
      .toEqual([run.input, "early", "later", "new question", "unrelated"]);
  });

  it("does not replay the off-page prompt or earlier calls when a saved call identifies the page", () => {
    const call = (id: string) => ({ id, name: "read", arguments: {} });
    const page: Message[] = [{ role: "user", content: "hint" },
      { role: "assistant", content: "", toolCalls: [call("saved")] },
      { role: "tool", content: "result", toolCallId: "saved" }];
    const replay = ["old", "saved", "new"].map((id, i) => ({
      runId: run.runId, sequence: i + 1, event: { type: "tool_call" as const, toolCall: call(id) },
    }));
    const merged = mergeProjectionMessages(page, active, replay);
    expect(merged.slice(0, -1)).toEqual(page);
    expect(merged.at(-1)?.toolCalls).toEqual([call("new")]);
  });

  it("keeps the live suffix after a marked steer when the original input is off-page", () => {
    const toolCall = { id: "saved", name: "read", arguments: {} };
    const page: Message[] = [guide, { role: "assistant", content: "", toolCalls: [toolCall] },
      { role: "tool", content: "result", toolCallId: toolCall.id }, later];
    const replay: AgentEvent[] = [
      { type: "text_chunk", text: "early" }, { type: "tool_call", toolCall },
      { type: "text_chunk", text: "later and live" },
    ];
    const merged = mergeProjectionMessages(page, active,
      replay.map((event, i) => ({ event, runId: run.runId, sequence: i + 1 })));
    expect(merged.slice(0, -1)).toEqual(page);
    expect(merged.at(-1)?.content).toBe(" and live");
  });

  it("trusts the persisted final reply ID on a partial page, not equal wording from a different run", () => {
    const page: Message[] = [{ role: "user", content: "hint" },
      { ...later, presentation: { forkPoint: { messageId: "reply" } } }];
    const done = (messageId: string) => ({ runId: run.runId, sequence: 4,
      event: { type: "done" as const, finalText: "later", forkPoint: { messageId } } });
    const terminal = { ...active, status: "terminal" as const, terminalAt: 2 };
    expect(mergeProjectionMessages(page, terminal, [...events, done("reply")])).toEqual(page);
    expect(mergeProjectionMessages(page, terminal, [...events, done("different")])
      .map(row => row.content)).toEqual(["hint", "later", run.input, "early", "later"]);
  });
});

it("uses native segment ownership when a Codex steer repeats the original input", () => {
  const user = (segmentIndex: number): Message => ({ role: "user", content: run.input,
    presentation: { executionTrace: { turnId: "turn", segmentIndex } } });
  const history: Message[] = [user(0), { role: "assistant", content: "early" }, user(1),
    { role: "assistant", content: "later" }];
  expect(mergeProjectionMessages(history, { ...run, agentType: "codex" }, events)).toEqual(history);
});

it.each([["codex", "codex-trace:t:agent:b"], ["copilot", "t:b"]] as const)(
  "does not replay off-page %s messages before an identified item", (agentType, historyId) => {
    const page: Message[] = [{ role: "assistant", content: "saved", historyId }];
    const replay = ["early", "saved", "live"].map((text, i) => ({
      runId: run.runId, sequence: i + 1,
      event: { type: "text_chunk" as const, turnId: "t", itemId: ["a", "b", "c"][i], text },
    }));
    const merged = mergeProjectionMessages(page, { ...run, agentType }, replay);
    expect(merged.map(row => row.content)).toEqual(["saved", "live"]);
    expect(merged[0]).toEqual(page[0]);
  },
);

it("does not inject the original Claude prompt into an explicit forward page after a steer", () => {
  const tail: Message[] = [
    { role: "user", content: run.input, name: "__native_steered:guide" },
    { role: "assistant", content: "later" },
  ];
  expect(mergeProjectionMessages(tail, { ...run, agentType: "claude-code" }, events)).toEqual(tail);
});

describe.each(["zcode", "deepseek-harness"] as const)("%s mid-turn history", agentType => {
  it.each(["guide", run.input])("keeps '%s' between saved and streaming text, including after persistence", guide => {
    const rows = [["user", run.input], ["assistant", "early"], ["user", guide], ["assistant", "later"]];
    const history = agentType === "zcode"
      ? decodeZCodeHistory(rows.map(([role, text], i) => ({
          info: { role, messageId: "m" + i, metadata: i === 2 ? { turnSteerDelivery: "guide" } : {} },
          parts: [{ type: "text", text }],
        })))
      : decodeHarnessHistory([{ event: { type: "turn/start", data: { turn: 1 } } },
          ...rows.map(([role, content], i) => ({ event: { seq: i + 1,
            type: role === "user" ? "user/message" : "assistant/message",
            data: role === "user" ? { role, content } : { turn: 1, message: { role, content } },
          } }))]).messages;
    expect(history[2].name).toMatch(/^__native_steered:/);
    for (const length of [3, 4]) {
      const merged = mergeProjectionMessages(history.slice(0, length), { ...run, agentType }, events);
      expect(merged.map(row => row.content)).toEqual([run.input, "early", guide, "later"]);
    }
  });

  it("recognizes the latest ordinary input even when it repeats a prior turn", () => {
    const history: Message[] = [
      { role: "user", content: run.input }, { role: "assistant", content: "early" },
      { role: "user", content: run.input },
    ];
    expect(mergeProjectionMessages(history, { ...run, agentType }, events.slice(0, 1))
      .map(row => row.content)).toEqual([run.input, "early", run.input, "early"]);
  });
});
