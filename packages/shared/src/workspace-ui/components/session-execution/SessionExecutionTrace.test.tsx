import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import SessionExecutionTrace from "./SessionExecutionTrace";
import { ExecutionTraceContent } from "./ExecutionTrace";
import { groupSessionExecutionMessages, sessionExecutionTraceProps, type SessionExecutionGroup } from "../../lib/session-execution/session-execution-trace";
import type { ChatMessage } from "../../stores/agentStore";

function renderTrace(group: SessionExecutionGroup, timedTurns = new Set<string>()) {
  const trace = sessionExecutionTraceProps(group, timedTurns);
  return trace && <SessionExecutionTrace key={group.id} {...trace}
    renderContent={text => text} runtimeProgress={[]} nativeSubagents={{}} onLoadResult={vi.fn()}
  />;
}

function renderTranscript(messages: ChatMessage[], isRunning: boolean) {
  const timedTurns = new Set<string>();
  return renderToStaticMarkup(<>{groupSessionExecutionMessages(messages, isRunning).map(message => message.executionGroup
    ? renderTrace(message.executionGroup, timedTurns)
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
    expect(html.match(/execution-activity-block__preview--active/g)).toHaveLength(2);
    expect(html).not.toContain("rg sendTurn");
    expect(html).toContain("execution-trace__summary");
    expect(html).toContain("已工作 0 秒");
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
