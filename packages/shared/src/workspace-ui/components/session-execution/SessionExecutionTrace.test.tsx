import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import SessionExecutionTrace from "./SessionExecutionTrace";
import { ExecutionTraceContent } from "./ExecutionTrace";
import { executionInputBoundaries, groupSessionExecutionMessages, sessionExecutionTraceProps, type ExecutionBoundary, type SessionExecutionGroup } from "../../lib/session-execution/session-execution-trace";
import type { ChatMessage } from "../../stores/agentStore";

function renderTrace(group: SessionExecutionGroup, timedTurns = new Set<string>(), boundary?: ExecutionBoundary, sessionId?: string) {
  const trace = sessionExecutionTraceProps({ ...group, isRunning: group.isRunning && !boundary }, timedTurns);
  return trace && <SessionExecutionTrace key={group.id} {...trace} boundary={boundary} sessionId={sessionId}
    renderContent={text => text} runtimeProgress={[]} nativeSubagents={{}} onLoadResult={vi.fn()}
  />;
}

function renderTranscript(messages: ChatMessage[], isRunning: boolean, sessionId?: string) {
  const timedTurns = new Set<string>();
  const grouped = groupSessionExecutionMessages(messages, isRunning);
  const boundaries = executionInputBoundaries(grouped);
  return renderToStaticMarkup(<>{grouped.map(message => message.executionGroup
    ? renderTrace(message.executionGroup, timedTurns, boundaries.get(message.id), sessionId)
    : <div key={message.id}>{message.askUser?.answer ?? message.content}</div>)}</>);
}

function render(isRunning: boolean, durationMs?: number) {
  return renderToStaticMarkup(renderTrace({
    id: "session-execution:user:0", turnId: "session-execution:user", isRunning, durationMs, messages: [{
      id: "progress", role: "assistant", content: "核对发送入口",
      timestamp: 1, presentation: { agentMessagePhase: "commentary" },
      toolCalls: [{ id: "call", name: "shell", arguments: { command: "rg sendTurn" }, result: "" }],
    }],
  }));
}

describe("SessionExecutionTrace", () => {
  it.each([false, true])("keeps DeepSeek thinking above the streaming answer (separate rows: %s)", separate => {
    const reasoning = [{ itemId: "attempt-5", sectionIndex: 0, text: "Since they have programming proficiency" }];
    const answer: ChatMessage = { id: "answer", role: "assistant", content: "明白了：每天 30 分钟。", timestamp: 2 };
    const messages: ChatMessage[] = separate
      ? [{ id: "thought", role: "assistant", content: "", timestamp: 1, presentation: { reasoning } }, answer]
      : [{ ...answer, presentation: { reasoning } }];
    const grouped = groupSessionExecutionMessages([{ id: "user", role: "user", content: "3 个月吧", timestamp: 0 }, ...messages], true);
    const group = grouped.at(-1)?.executionGroup!;
    const html = renderToStaticMarkup(<SessionExecutionTrace group={group} showWorkDuration showLiveReasoning
      renderContent={text => text} runtimeProgress={[]} nativeSubagents={{}} onLoadResult={vi.fn()} />);

    expect(html).toContain('class="execution-activity-block__preview">Since they have programming proficiency');
    expect(html.indexOf("Since they have programming proficiency")).toBeLessThan(html.indexOf(answer.content));
    expect(html.match(/class="execution-activity-block__preview"/g)).toHaveLength(1);
    expect(html).not.toContain("execution-activity-block__preview--active");
  });

  it("highlights a genuinely later DeepSeek thought after the answer without replaying older thinking", () => {
    const messages: ChatMessage[] = [
      { id: "answer", role: "assistant", content: "明白了。", timestamp: 1,
        presentation: { agentMessagePhase: "commentary", reasoning: [{ itemId: "first", sectionIndex: 0, text: "Earlier thought" }] } },
      { id: "next", role: "assistant", content: "", timestamp: 2,
        presentation: { reasoning: [{ itemId: "second", sectionIndex: 0, text: "Next thought" }] } },
    ];
    const html = renderToStaticMarkup(<ExecutionTraceContent messages={messages} active showLiveReasoning
      renderContent={text => text} runtimeProgress={[]} nativeSubagents={{}} onLoadResult={vi.fn()} />);

    expect(html.indexOf("Earlier thought")).toBeLessThan(html.indexOf("明白了。"));
    expect(html.indexOf("Next thought")).toBeGreaterThan(html.indexOf("明白了。"));
    expect(html).toContain('execution-activity-block__preview--active">Next thought');
    expect(html.match(/execution-activity-block__preview--active/g)).toHaveLength(1);
  });

  it("can keep a running trace collapsed until opened", () => {
    const html = renderToStaticMarkup(<SessionExecutionTrace
      group={{ id: "bot-work", turnId: "bot-turn", isRunning: true, messages: [
        { id: "progress", role: "assistant", content: "正在核对执行步骤", timestamp: 1,
          presentation: { agentMessagePhase: "commentary" } },
      ] }}
      showWorkDuration expandWhileRunning={false}
      renderContent={text => text} runtimeProgress={[]} nativeSubagents={{}} onLoadResult={vi.fn()}
    />);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain("正在核对执行步骤");
  });

  it("shows the total only after the last native input on a cold compatibility restore", () => {
    const messages: ChatMessage[] = [0, 1].flatMap(segmentIndex => [
      { id: "input" + segmentIndex, role: "user" as const, content: "提问" + segmentIndex, timestamp: 1,
        presentation: { executionTrace: { turnId: "turn", segmentIndex }, completionDurationMs: 197_000 } },
      { id: "step" + segmentIndex, role: "assistant" as const, content: "检查", timestamp: 2,
        presentation: { agentMessagePhase: "commentary" as const } },
    ]);
    const html = renderTranscript(messages, false);
    expect(html.match(/已工作 3 分 17 秒/g)).toHaveLength(1);
    expect(html.indexOf("已工作")).toBeGreaterThan(html.indexOf("提问1"));
    expect(html).toContain("执行过程");
  });

  it("restores both question splits and continues the same turn below the answers", () => {
    const work = (id: string): ChatMessage => ({ id, role: "assistant", content: "核对", timestamp: 1,
      presentation: { agentMessagePhase: "commentary" } });
    const card = (id: string): ChatMessage => ({ id, role: "assistant", content: "", timestamp: 1,
      askUser: { questionId: id, question: "继续？", answered: true, answer: "继续" } });
    const messages: ChatMessage[] = [
      { id: "user", role: "user", content: "开始", timestamp: 1 },
      work("a"), card("q1"), work("b"), card("q2"), work("c"),
    ];
    const scope = "session-execution:user";
    const times = new Map([[`agentroam.execution-clock:${scope}`, "10000"],
      [`agentroam.execution-split:${scope}:0`, "175000"], [`agentroam.execution-split:${scope}:1`, "388000"]]);
    vi.stubGlobal("window", { sessionStorage: { getItem: (key: string) => times.get(key) ?? null } });
    const now = vi.spyOn(Date, "now").mockReturnValue(444_000);
    try {
      const live = renderTranscript(messages, true);
      expect(live.match(/已工作[^<]*/g)).toEqual(["已工作 2 分 55 秒", "已工作 6 分 28 秒", "已工作 7 分 14 秒"]);
      const done = renderTranscript([...messages, { ...work("done"),
        presentation: { agentMessagePhase: "final_answer", completionDurationMs: 490_000 } }], false);
      expect(done.match(/已工作[^<]*/g)).toEqual(["已工作 2 分 55 秒", "已工作 6 分 28 秒", "已工作 8 分 10 秒"]);
    } finally {
      now.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the observed split above an insertion and resumes only the same turn below", () => {
    const messages: ChatMessage[] = [
      { id: "user", role: "user", content: "开始", timestamp: 1 },
      { id: "work", role: "assistant", content: "执行中", timestamp: 1, presentation: { agentMessagePhase: "commentary" } },
      { id: "steer", role: "user", content: "补充", isSteered: true, timestamp: 1 },
      { id: "more", role: "assistant", content: "继续", timestamp: 1, presentation: { agentMessagePhase: "commentary" } },
    ];
    const scope = JSON.stringify(["session-A", "session-execution:user"]);
    const times = new Map([[`agentroam.execution-clock:${scope}`, "10000"],
      [`agentroam.execution-split:${scope}:0`, "810000"]]);
    vi.stubGlobal("window", { sessionStorage: { getItem: (key: string) => times.get(key) ?? null } });
    const now = vi.spyOn(Date, "now").mockReturnValue(825_000);
    try {
      const live = renderTranscript(messages, true, "session-A");
      expect(live).toContain("已工作 13 分 30 秒");
      expect(live).toContain("已工作 13 分 35 秒");
      const completed = renderTranscript([...messages, { id: "final", role: "assistant", content: "好了", timestamp: 1,
        presentation: { completionDurationMs: 832_000 } }], false, "session-A");
      expect(completed).toContain("已工作 13 分 30 秒");
      expect(completed).toContain("已工作 13 分 52 秒");
      const next = renderTranscript(messages.map(m => m.isSteered ? { ...m, isSteered: false } : m), true, "session-A");
      expect(next).toContain("已工作 0 秒");
      expect(next).not.toContain("已工作 13 分 35 秒");
      expect(renderTranscript(messages, true, "session-B")).not.toContain("已工作 13 分");
    } finally {
      now.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("renders a computer completion as an accessible icon without showing the raw marker", () => {
    const raw = '::browser-complete{title="Checked desktop session activity"}';
    const renderContent = vi.fn((text: string) => text);
    const html = renderToStaticMarkup(<ExecutionTraceContent
      messages={[{ id: "completed", role: "assistant", content: raw, timestamp: 1,
        presentation: { agentMessagePhase: "commentary" } }]}
      renderContent={renderContent} runtimeProgress={[]} nativeSubagents={{}} onLoadResult={vi.fn()}
    />);
    expect(html).toContain('role="img" aria-label="电脑操作已完成"');
    expect(html).toContain('title="电脑操作已完成 · Checked desktop session activity"');
    expect(html).toContain("lucide-monitor-check");
    expect(html).not.toContain(raw);
    expect(renderContent).not.toHaveBeenCalled();
  });

  it.each([false, true])("hides an empty completed process after a question reply (running: %s)", (isRunning) => {
    const answer = "收到，我现在发送协议，并逐条核对发送记录。";
    const html = renderTranscript([
      { id: "user", role: "user", content: "发送协议", timestamp: 1 },
      { id: "question", role: "assistant", content: "", timestamp: 2,
        askUser: { questionId: "q", question: "请解锁电脑", answered: true, answer: "已解锁" } },
      { id: "answer", role: "assistant", content: answer, timestamp: 3,
        presentation: { agentMessagePhase: "final_answer", completionDurationMs: 1_000,
          reasoning: [{ sectionIndex: 0, text: "根据用户回复继续" }] } },
    ], isRunning);
    expect(html).toContain("已解锁");
    expect(html).toContain(answer);
    expect(html).not.toContain("已工作");
    expect(html).not.toContain("execution-trace");
  });

  it.each([{ messages: [] }, { messages: [{ id: "thinking", role: "assistant" as const, content: "", timestamp: 1,
    presentation: { reasoning: [{ sectionIndex: 0, text: "核对用户回复" }] } }] }])("keeps running activity visible before tools arrive: %j", ({ messages }) => {
    const html = renderToStaticMarkup(renderTrace({ id: "pending", turnId: "turn", isRunning: true, messages }));
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("已工作 0 秒");
  });

  it("shows one clock across compaction in both live and completed turns", () => {
    const messages: ChatMessage[] = [
      { id: "user", role: "user", content: "查 Wiki", timestamp: 1 },
      { id: "before", role: "assistant", content: "搜索工作区", timestamp: 2,
        presentation: { agentMessagePhase: "commentary" } },
      { id: "compact", role: "assistant", content: "上下文已压缩", timestamp: 3, isCompactionSummary: true },
      { id: "after", role: "assistant", content: "核对仓库", timestamp: 4,
        presentation: { agentMessagePhase: "commentary" } },
    ];
    const running = renderTranscript(messages, true);
    expect(running.match(/已工作/g)).toHaveLength(1);
    expect(running).toContain("搜索工作区");
    expect(running).toContain("核对仓库");
    expect(running.indexOf("已工作")).toBeLessThan(running.indexOf("上下文已压缩"));
    expect(running.indexOf("上下文已压缩")).toBeLessThan(running.indexOf("执行过程"));

    const completed = renderTranscript([...messages, {
      id: "answer", role: "assistant", content: "仓库已找到", timestamp: 5,
      presentation: { agentMessagePhase: "final_answer", completionDurationMs: 27_000 },
    }], false);
    expect(completed.match(/已工作 27 秒/g)).toHaveLength(1);
    expect(completed.match(/aria-expanded="false"/g)).toHaveLength(2);
  });

  it("gives the clock to visible activity when an earlier completed segment has only reasoning", () => {
    const html = renderTranscript([
      { id: "user", role: "user", content: "查 Wiki", timestamp: 1 },
      { id: "thinking", role: "assistant", content: "", timestamp: 2,
        presentation: { reasoning: [{ sectionIndex: 0, text: "准备搜索" }] } },
      { id: "compact", role: "assistant", content: "上下文已压缩", timestamp: 3, isCompactionSummary: true },
      { id: "after", role: "assistant", content: "核对仓库", timestamp: 4,
        presentation: { agentMessagePhase: "commentary" } },
      { id: "answer", role: "assistant", content: "仓库已找到", timestamp: 5,
        presentation: { agentMessagePhase: "final_answer", completionDurationMs: 27_000 } },
    ], false);
    expect(html.match(/已工作 27 秒/g)).toHaveLength(1);
    expect(html).not.toContain("执行过程");
  });

  it("keeps a running process visible", () => {
    const html = render(true);
    expect(html).toContain('data-message-id="session-execution:user:0"');
    expect(html).toContain("核对发送入口");
    expect(html).toContain("execution-activity-block");
    expect(html.match(/execution-activity-block__preview--active/g)).toHaveLength(1);
    expect(html).toContain('class="execution-trace__duration">已工作 0 秒');
    expect(html).not.toContain("rg sendTurn");
    expect(html).toContain("execution-trace__summary");
  });

  it("unmounts a completed process and shows an accessible disclosure with timing", () => {
    const html = render(false, 65_000);
    expect(html).toContain("已工作 1 分 5 秒");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("aria-controls=");
    expect(html).not.toContain("execution-trace__timeline");
    expect(html).not.toContain("核对发送入口");
  });

  it("keeps old history collapsible when native completion timing is unavailable", () => {
    expect(render(false)).toContain("已工作");
    expect(render(false)).not.toContain("秒");
  });

  it("folds mixed operations under the latest summary while preserving commentary", () => {
    const html = renderToStaticMarkup(<ExecutionTraceContent
      messages={[{
        id: "mixed", role: "assistant", content: "配置已经核对完成。", timestamp: 1,
        presentation: {
          agentMessagePhase: "commentary",
          reasoning: [{ sectionIndex: 0, text: "先核对配置与调用入口。" }],
        },
        toolCalls: [
          { id: "read-1", name: "Read", arguments: { file_path: "/private/config.ts" }, result: "large hidden result" },
          { id: "read-2", name: "read", arguments: { filePath: "/private/config.ts" }, result: "" },
          { id: "edit", name: "edit", arguments: {}, result: "" },
          { id: "command", name: "exec_command", arguments: { cmd: "secret command arguments" }, result: "" },
        ],
      }]}
      renderContent={text => text} runtimeProgress={[]} nativeSubagents={{}} onLoadResult={vi.fn()}
    />);
    expect(html).toContain("先核对配置与调用入口。");
    expect(html).toContain("配置已经核对完成。");
    expect(html.match(/class="execution-activity-block"/g)).toHaveLength(1);
    expect(html).toContain("4 项");
    expect(html).not.toContain("tool-call-group");
    expect(html).not.toContain("reasoning-summary__toggle");
    expect(html).not.toContain("tool-call-group__items");
    expect(html).not.toContain("tool-call-group__count");
    expect(html).not.toContain("private/config");
    expect(html).not.toContain("large hidden result");
    expect(html).not.toContain("secret command arguments");
    expect(html).not.toContain("aria-busy");
  });

  it("merges operations separated only by hidden reasoning without crossing visible prose", () => {
    const tool = (id: string, name: string) => ({ id, role: "assistant" as const, content: "", timestamp: 1,
      presentation: { reasoning: [{ sectionIndex: 0, text: `hidden-${id}` }] },
      toolCalls: [{ id, name, arguments: { command: id }, result: "" }] });
    const html = renderToStaticMarkup(<ExecutionTraceContent messages={[
      tool("one", "shell"),
      { id: "thinking", role: "assistant", content: "", timestamp: 2,
        presentation: { reasoning: [{ sectionIndex: 0, text: "hidden-separator" }] } },
      tool("two", "exec_command"),
      { id: "commentary", role: "assistant", content: "接下来继续核对。", timestamp: 3,
        presentation: { agentMessagePhase: "commentary" } },
      tool("three", "Bash"),
    ]} renderContent={text => text} runtimeProgress={[]} nativeSubagents={{}} onLoadResult={vi.fn()} />);
    expect(html.match(/class="execution-activity-block"/g)).toHaveLength(2);
    expect(html).toContain("2 项");
    expect(html).toContain("接下来继续核对。");
    expect(html).toContain('class="execution-activity-block__preview">hidden-two');
    expect(html).not.toContain("hidden-one");
    expect(html).not.toContain("reasoning-summary__content");
  });

  it("drives activity from the run state and preserves failures without animating stale pending tools", () => {
    const renderTool = (toolCall: { id: string; name: string; arguments: {}; result?: string; isError?: boolean }, active = false) => renderToStaticMarkup(<ExecutionTraceContent
      messages={[{ id: "custom", role: "assistant", content: "", timestamp: 1, toolCalls: [toolCall] }]}
      active={active}
      renderContent={text => text} runtimeProgress={[]} nativeSubagents={{}} onLoadResult={vi.fn()}
    />);
    const pending = renderTool({ id: "one", name: "constructor", arguments: {} });
    expect(pending).toContain("调用了工具");
    expect(pending).not.toContain('aria-busy="true"');
    const running = renderTool({ id: "one", name: "constructor", arguments: {}, result: "" }, true);
    expect(running).toContain('aria-busy="true"');
    expect(running).toContain("execution-activity-block__preview--active");
    const failed = renderTool({ id: "one", name: "new_custom_tool", arguments: {}, result: "", isError: true });
    expect(failed).toContain("1 项失败");
    expect(failed).not.toContain("aria-busy");
  });
});
