import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../stores/agentStore";
import { executionInputBoundaries, groupSessionExecutionMessages, sessionExecutionActivity, sessionExecutionTraceProps, startsExecutionTurn } from "./session-execution-trace";
import { messageActionPolicy } from "../messages/message-actions";
import { applyCodexLiveExecutionEvent } from "./codex-execution-trace";

function message(id: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role: "assistant", content: "", timestamp: 1, ...extra };
}
const user = (id = "user") => message(id, { role: "user", content: "画出消息发送到完结的流程" });
const reasoning = [{ sectionIndex: 0, text: "整理完整流程" }];
const tool = message("tool", {
  content: "核对发送入口", presentation: { reasoning },
  toolCalls: [{ id: "call", name: "shell", arguments: { command: "rg sendTurn" }, result: "" }],
});
const final = message("final", { content: "流程如下：\n```mermaid\ngraph TD; A-->B\n```", presentation: { reasoning } });

describe("session execution activity ownership", () => {
  it("keeps the last Codex segment's identity and clock when an older page prepends the start of the same turn", () => {
    const input = (index: number) => ({
      ...user("user-" + index), presentation: { executionTrace: { turnId: "native-turn", segmentIndex: index } },
    });
    const latest = [input(1), { ...tool, id: "second" }];
    const tail = groupSessionExecutionMessages(latest, true);
    const merged = groupSessionExecutionMessages([input(0), tool, ...latest], true);
    const blocks = merged.flatMap(row => row.executionGroup ? [row.executionGroup] : []);
    expect(blocks.map(block => block.segmentIndex)).toEqual([0, 1]);
    expect(new Set(merged.map(row => row.id)).size).toBe(merged.length);
    expect(blocks[1].id).toBe(tail.at(-1)?.id);
    expect(executionInputBoundaries(merged).get(blocks[0].id)).toBe("steer");
    expect(sessionExecutionActivity(merged, true)).toEqual({ kind: "message", messageId: blocks[1].id });
    const clocks = new Set<string>();
    expect(blocks.map(block => sessionExecutionTraceProps(block, clocks)?.showWorkDuration)).toEqual([true, true]);
  });

  it("keeps a switch divider between tool activity and the next Agent's messages", () => {
    const divider = message("switch", { name: "__thread_switch__", content: "zcode → opencode" });
    const next = user("next");
    const projected = groupSessionExecutionMessages([user(), tool, divider, next], false);
    expect(projected.at(-2)).toEqual(divider);
    expect(projected.at(-1)).toEqual(next);
  });

  it("stops an earlier clock at acceptance and honors the next native turn identity", () => {
    const trace = (turnId: string, segmentIndex: number) => message(turnId + segmentIndex, {
      executionTrace: { turnId, segmentIndex, revision: "r" },
    });
    const first = trace("a", 0);
    const steer = { ...user("steer"), isSteered: true };
    expect(executionInputBoundaries([first, steer]).get(first.id)).toBe("steer");
    expect(executionInputBoundaries([first, steer, trace("b", 0)]).get(first.id)).toBe("next-turn");
    expect([...executionInputBoundaries([
      first, user("joined"), trace("a", 1), steer, trace("a", 2), user("new"), trace("b", 0),
    ])]).toEqual([["a2", "next-turn"], ["a1", "steer"], ["a0", "steer"]]);
    expect(executionInputBoundaries([
      first, { ...steer, isQueued: true }, { ...user(), isCompactionSummary: true }, { ...user(), sendState: "failed" },
    ]).size).toBe(0);
  });

  it("shares the turn start across steers but gives each accepted input its own reading", () => {
    const messages = groupSessionExecutionMessages([
      user(), tool, { ...user("summary"), isCompactionSummary: true }, tool,
      { ...user("one"), isSteered: true }, tool, { ...user("two"), isSteered: true }, tool,
      user("fresh"), tool,
    ], true);
    const boundaries = executionInputBoundaries(messages);
    expect(messages.flatMap(({ executionGroup: group }) => group
      ? [[group.turnId, group.segmentIndex, boundaries.get(group.id)]] : [])).toEqual([
      ["session-execution:user", 0, "steer"], ["session-execution:user", 0, "steer"],
      ["session-execution:user", 1, "steer"], ["session-execution:user", 2, "next-turn"],
      ["session-execution:fresh", 0, undefined],
    ]);
  });

  it("moves activity to the last visible native segment without highlighting old progress", () => {
    const earlier = message("earlier", { executionTrace: { turnId: "turn", segmentIndex: 0, revision: "r" } });
    const latest = message("latest", { executionTrace: { turnId: "turn", segmentIndex: 1, revision: "r" } });
    expect(sessionExecutionActivity([user(), earlier, user("follow-up"), latest], true))
      .toEqual({ kind: "message", messageId: "latest" });
    expect(sessionExecutionActivity([user(), earlier, user("new")], true)).toEqual({ kind: "pending" });
    expect(sessionExecutionActivity([user(), earlier], false)).toEqual({ kind: "none" });
  });

  it("stops at a pending question or final answer and resumes after new work arrives", () => {
    const question = message("question", { askUser: { questionId: "q", question: "选哪个" } });
    expect(sessionExecutionActivity([user(), tool, question], true)).toEqual({ kind: "none" });
    expect(sessionExecutionActivity([user(), tool, question, tool], true)).toEqual({ kind: "message", messageId: "tool" });
    expect(sessionExecutionActivity([user(), tool, { ...final, presentation: { agentMessagePhase: "final_answer" } }], true))
      .toEqual({ kind: "none" });
    expect(sessionExecutionActivity([user(), message("frozen", { executionTrace: { turnId: "engine-frozen:old", revision: "r" } })], true))
      .toEqual({ kind: "none" });
  });

  it("uses the same ownership rule for shared groups and ignores queued messages", () => {
    const messages = groupSessionExecutionMessages([user(), tool], true);
    expect(sessionExecutionActivity([...messages, { ...user("queued"), isQueued: true }], true))
      .toEqual({ kind: "message", messageId: "session-execution:user:0" });
    expect(sessionExecutionActivity([], true)).toEqual({ kind: "pending" });
  });
});

describe("Session execution display projection", () => {
  it("groups completed progress, tools and final reasoning while preserving the final answer", () => {
    const source = [user(), tool, final];
    const before = JSON.stringify(source);
    const projected = groupSessionExecutionMessages(source, false);
    expect(projected.map(entry => entry.id)).toEqual(["user", "session-execution:user:0", "final"]);
    const group = projected[1].executionGroup!;
    expect(group.isRunning).toBe(false);
    expect(group.messages[0].presentation?.agentMessagePhase).toBe("commentary");
    expect(group.messages[0].toolCalls?.[0].result).toBe("");
    expect(group.messages[1].presentation?.reasoning).toEqual(reasoning);
    expect(group.messages[1].content).toBe("");
    expect(projected[2].content).toBe(final.content);
    expect(projected[2].presentation?.reasoning).toBeUndefined();
    expect(messageActionPolicy(projected, 2, false).showCopy).toBe(true);
    expect(JSON.stringify(source)).toBe(before);
  });

  it("keeps an active turn expanded and collapses only that turn on completion", () => {
    const source = [user("old"), tool, final, user("new"), message("progress", { content: "正在检查" })];
    const active = groupSessionExecutionMessages(source, true);
    const groups = active.flatMap(entry => entry.executionGroup ? [entry.executionGroup] : []);
    expect(groups.map(group => group.isRunning)).toEqual([false, true]);
    expect(groups[1].messages[0].content).toBe("正在检查");
    const completed = groupSessionExecutionMessages([...source, message("new-final", { content: "完成" })], false);
    expect(completed.find(entry => entry.executionGroup?.id === groups[1].id)?.executionGroup?.isRunning).toBe(false);
    expect(completed.at(-1)?.content).toBe("完成");
  });

  it("uses authoritative timing even while the session is admitting the next queued run", () => {
    const projected = groupSessionExecutionMessages([user(), tool, {
      ...final, presentation: { reasoning, completionDurationMs: 65_000 },
    }], true);
    expect(projected[1].executionGroup).toMatchObject({ isRunning: false, durationMs: 65_000 });
    expect(projected.at(-1)?.content).toBe(final.content);
  });

  it("shows the native turn duration across a steering message and a later broker receipt", () => {
    const projected = groupSessionExecutionMessages([
      { ...user(), presentation: { completionDurationMs: 65_000 } },
      tool,
      { ...user("guided"), isSteered: true },
      { ...final, presentation: { runResult: { status: "completed", reason: "completed", durationMs: 70_000 } } },
    ], false);
    expect(projected.flatMap(entry => entry.executionGroup ? [entry.executionGroup.durationMs] : []))
      .toEqual([65_000]);
  });

  it("leaves pending questions, widgets and compaction outside the disclosure in order", () => {
    const question = message("question", { askUser: { questionId: "q", question: "选择方案" } });
    const widget = message("widget", { widget: { widgetId: "w", widgetType: "show", data: {} } });
    const compaction = message("compaction", { content: "压缩完成", isCompactionSummary: true });
    const projected = groupSessionExecutionMessages([user(), tool, question, widget, compaction, final], false);
    expect(projected.map(entry => entry.id)).toEqual([
      "user", "session-execution:user:0", "question", "widget", "compaction", "session-execution:user:1", "final",
    ]);
    expect(projected.find(entry => entry.id === "question")).toBe(question);
    expect(projected.flatMap(entry => entry.executionGroup?.messages ?? [])).not.toContain(question);
  });

  it("does not regroup an unanchored page or Codex execution carriers", () => {
    const carrier = message("codex", { executionTrace: { turnId: "original", revision: "rev" } });
    expect(groupSessionExecutionMessages([tool, final], false)).toEqual([tool, final]);
    expect(groupSessionExecutionMessages([user(), carrier], false)).toEqual([user(), carrier]);
  });

  it("folds an explicitly owned native prefix while preserving its final answer and following input", () => {
    const scoped = (entry: ChatMessage) => ({ ...entry, presentation: { ...entry.presentation, executionTrace: { turnId: "native-prefix" } } });
    const source = [scoped(tool), scoped(message("more", { toolCalls: [{ id: "more-call", name: "Read", arguments: {}, result: "text" }] })),
      scoped(final), user("next")];
    const result = groupSessionExecutionMessages(source, false);
    expect(result.map(entry => entry.id)).toEqual(["session-execution:native-prefix:0", "final", "next"]);
    expect(result[0].executionGroup?.messages.flatMap(entry => entry.toolCalls ?? []).map(call => call.id)).toEqual(["call", "more-call"]);
    expect(result[1].content).toBe(final.content);
    expect(result[2]).toBe(source[3]);
    expect(result.filter(entry => entry.role === "user")).toEqual([source[3]]);

    const anchored = groupSessionExecutionMessages([scoped(user("original")), ...source], false);
    expect(anchored[1].executionGroup?.id).toBe(result[0].executionGroup?.id);
  });

  it("folds a complete compacted prefix using its display scope without adding a user bubble", () => {
    const prefix = { ...tool, historyPrefixId: "history-prefix:session:thought" };
    const result = groupSessionExecutionMessages([prefix, final, user("next")], false);
    expect(result[0].executionGroup?.id).toBe("session-execution:history-prefix:session:thought:0");
    expect(result[1].content).toBe(final.content);
    expect(result.filter(entry => entry.role === "user").map(entry => entry.id)).toEqual(["next"]);
    expect(result[0].presentation?.executionTrace).toBeUndefined();
  });

  it("does not add a disclosure to a plain answer with no execution process", () => {
    const answer = message("answer", { content: "你好" });
    expect(groupSessionExecutionMessages([user(), answer], false)).toEqual([user(), answer]);
  });

  it("keeps explicit commentary inside the process instead of treating it as a final answer", () => {
    const commentary = message("progress", { content: "仍在检查", presentation: { agentMessagePhase: "commentary" } });
    const projected = groupSessionExecutionMessages([user(), commentary], false);
    expect(projected).toHaveLength(2);
    expect(projected[1].executionGroup?.messages[0].content).toBe("仍在检查");
  });

  it("shows legacy history and replayed commentary once without hiding equal text on another item", () => {
    const id = "codex-trace:turn:agent:progress";
    const saved = message("history-message.v1.2.abc", {
      content: "正在检查历史会话",
      presentation: { agentMessagePhase: "commentary", nativeMessageId: id },
    });
    const chunk = (text: string, itemId = "progress") => ({
      type: "text_chunk" as const, text, itemId, turnId: "turn", messagePhase: "commentary" as const,
    });
    const partial = applyCodexLiveExecutionEvent([user(), saved], "turn", chunk("正在检查"));
    expect(groupSessionExecutionMessages(partial, true).find(row => row.executionTrace)?.executionTrace?.liveMessages).toEqual([]);
    const extended = applyCodexLiveExecutionEvent(partial, "turn", chunk("历史会话，已恢复"));
    const distinct = applyCodexLiveExecutionEvent(extended, "turn", chunk("正在检查历史会话", "another"));
    const projected = groupSessionExecutionMessages(distinct, true);
    expect(projected.find(row => row.id === saved.id)?.content).toBe("正在检查历史会话，已恢复");
    expect(projected.find(row => row.executionTrace)?.executionTrace?.liveMessages).toMatchObject([
      { id: "codex-trace:turn:agent:another", content: "正在检查历史会话" },
    ]);
    expect(distinct.find(row => row.executionTrace)?.executionTrace?.liveMessages).toHaveLength(2);
  });

  it("preserves steered input anchors and metadata used by final-answer actions", () => {
    const steered = message("steer", { role: "user", content: "补充", isSteered: true });
    const answer = { ...final, presentation: { reasoning, forkPoint: { turnId: "turn" }, completionDurationMs: 0 } };
    const projected = groupSessionExecutionMessages([user(), tool, steered, answer], false);
    expect(projected.find(entry => entry.id === "steer")).toBe(steered);
    expect(projected.at(-1)?.presentation).toMatchObject({ forkPoint: { turnId: "turn" }, completionDurationMs: 0 });
    expect(projected.at(-2)?.executionGroup?.durationMs).toBe(0);
  });

  it("does not complete an in-progress segment when a user steers the same run", () => {
    const steer = message("steer", { role: "user", content: "顺便检查测试", isSteered: true });
    const projected = groupSessionExecutionMessages([
      user(), message("progress", { content: "继续检查" }), steer, tool,
    ], true);
    const groups = projected.flatMap(entry => entry.executionGroup ? [entry.executionGroup] : []);
    expect(groups).toHaveLength(2);
    expect(groups.every(group => group.isRunning)).toBe(true);
    expect(projected.filter(startsExecutionTurn).map(row => row.id)).toEqual(["user"]);
    expect(projected.find(entry => entry.id === steer.id)).toBe(steer);
  });

  it("keeps an explicitly identified streaming final answer outside the process", () => {
    const projected = groupSessionExecutionMessages([user(), tool, {
      ...final, presentation: { reasoning, agentMessagePhase: "final_answer" },
    }], true);
    expect(projected[1].executionGroup?.isRunning).toBe(true);
    expect(projected.at(-1)?.content).toBe(final.content);
    expect(projected.at(-1)?.presentation?.reasoning).toBeUndefined();
  });

  it("does not promote progress before a failed terminal tool to a final answer", () => {
    const projected = groupSessionExecutionMessages([
      user(), message("progress", { content: "开始检查" }), tool,
    ], false);
    expect(projected).toHaveLength(2);
    expect(projected[1].executionGroup?.messages.map(entry => entry.id)).toEqual(["progress", "tool"]);
  });

  it("preserves attachments, named agent output and interaction metadata", () => {
    const attachment = message("attachment", { content: "附件", presentation: {
      attachments: [{ type: "image", name: "result.png", dataUrl: "data:image/png;base64,AA==" }],
    } });
    const subagent = message("subagent", { content: "子任务结果", agentName: "researcher" });
    const question = message("question", { askUser: { questionId: "q", question: "继续？", answered: true, answer: "继续" } });
    const projected = groupSessionExecutionMessages([user(), tool, attachment, subagent, question, final], false);
    for (const preserved of [attachment, subagent, question]) {
      expect(projected.find(entry => entry.id === preserved.id)).toBe(preserved);
    }
  });

  it("uses an actual terminal result on the user when there is no final response", () => {
    const failedUser = { ...user(), presentation: { runResult: {
      status: "failed" as const, reason: "provider_error" as const, durationMs: 5_000,
    } } };
    const projected = groupSessionExecutionMessages([failedUser, tool], true);
    expect(projected[0]).toBe(failedUser);
    expect(projected[1].executionGroup).toMatchObject({ isRunning: false, durationMs: 5_000 });
  });

  it("keeps loaded lazy native traces and their final message untouched", () => {
    const carrier = message("native", { executionTrace: {
      turnId: "turn", revision: "rev", segmentIndex: 1, historyItemKeys: ["tool:call"], liveMessages: [tool],
    } });
    const source = [user(), carrier, final];
    const projected = groupSessionExecutionMessages(source, false);
    expect(projected).toEqual(source);
    expect(projected[1]).toBe(carrier);
    expect(projected[2]).toBe(final);
  });
});
