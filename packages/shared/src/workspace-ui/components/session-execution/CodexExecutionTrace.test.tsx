import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { applyCodexLiveExecutionEvent, mergeCodexExecutionMessages, reconcileCodexExecutionSegments } from "../../lib/session-execution/codex-execution-trace";
import { mergePaginatedSessionHistory, mergeProgressiveSessionHistoryPage, restoreCodexExecutionTrace, restoreSessionHistoryPage } from "../../lib/session-history/session-history";
import { groupSessionExecutionMessages } from "../../lib/session-execution/session-execution-trace";
import CodexExecutionTrace, { renderWithCodexNotices } from "./CodexExecutionTrace";
import type { ChatMessage } from "../../stores/agentStore";
import { ExecutionTraceContent } from "./ExecutionTrace";

const source = readFileSync(new URL("./CodexExecutionTrace.tsx", import.meta.url), "utf8");

describe("CodexExecutionTrace", () => {
  function transcript(rows: ChatMessage[], expanded: boolean, inline = true) {
    return renderToStaticMarkup(<>{renderWithCodexNotices(groupSessionExecutionMessages(rows, true), inline,
      (message, index, notices) => message.executionTrace
        ? <CodexExecutionTrace key={message.id} trace={message.executionTrace} notices={notices}
            isRunning expandWhileRunning={expanded} active={false} loadTrace={vi.fn()} loadToolResult={vi.fn()}
            renderContent={text => text} runtimeProgress={[]} nativeSubagents={{}} />
        : <b key={message.id} data-index={index}>{message.content}</b>
    )}</>).replace(/<[^>]+>/g, "");
  }

  it("keeps a live notice visible once between progress items through replay and a core refresh", () => {
    const turnId = "t";
    const input = { role: "user" as const, content: "Input", id: "u", timestamp: 0,
      presentation: { executionTrace: { turnId, segmentIndex: 0 } } };
    const notice = { type: "text_chunk" as const, itemId: "notice", isAsyncNotice: true, turnId, text: "Alert" };
    let rows = applyCodexLiveExecutionEvent([input], turnId, {
      type: "text_chunk", turnId, itemId: "a", messagePhase: "commentary", text: "Before",
    });
    rows = applyCodexLiveExecutionEvent(rows, turnId, notice);
    rows = applyCodexLiveExecutionEvent(rows, turnId, {
      type: "text_chunk", turnId, itemId: "b", messagePhase: "commentary", text: "After",
    });
    rows = applyCodexLiveExecutionEvent(rows, turnId, notice);
    expect(transcript(rows, true)).toContain("BeforeAlertAfter");
    expect(transcript(rows, false).match(/Alert/g)).toHaveLength(1);
    expect(transcript(rows, false)).not.toContain("Before");
    const history = { delivery: "core", revision: "saved" } as const;
    const saved = restoreSessionHistoryPage({ history, messages: [
      { ...input, historyId: input.id },
      { role: "assistant", content: "Alert", presentation: { nativeMessageId: "codex-trace:t:agent:notice" } },
      { role: "assistant", content: "Done", presentation: { nativeMessageId: "codex-trace:t:agent:done", agentMessagePhase: "final_answer" } },
    ] });
    rows = mergeProgressiveSessionHistoryPage(rows, saved, "core", history);
    expect(transcript(rows, true)).toMatch(/BeforeAlertAfterDone$/);
    expect(transcript(rows, true, false)).toMatch(/BeforeAfterAlertDone$/);
  });

  it("uses persisted positions for equal notices, with a fallback when trace data is unavailable", () => {
    const executionTrace = { turnId: "t", segmentIndex: 0 };
    const id = (key: string) => "codex-trace:t:agent:" + key;
    const core = restoreSessionHistoryPage({ history: { delivery: "core", revision: "r" }, messages: [
      { role: "user", content: "Task", presentation: { executionTrace } },
      ...["a", "b"].map(key => ({ role: "assistant", content: "Same", presentation: { nativeMessageId: id(key) } })),
      { role: "assistant", content: "Done", presentation: { agentMessagePhase: "final_answer" } },
    ] });
    const progress = (content: string) => ({ role: "assistant", content, historyId: id(content),
      presentation: { executionTrace, agentMessagePhase: "commentary" as const } });
    const marker = (key: string) => ({ role: "assistant", content: "", historyId: "codex-notice:" + id(key), presentation: { executionTrace } });
    const trace = restoreCodexExecutionTrace({ history: { delivery: "trace", revision: "r" },
      messages: [progress("First"), marker("a"), progress("Second"), marker("b"), progress("Third")] });
    const reconciled = reconcileCodexExecutionSegments(core, trace);
    expect(transcript(reconciled, true)).toMatch(/SameSameDone$/);
    // Supply the loaded snapshot to the server-rendered component without a browser effect.
    const loaded = reconciled.map(row => row.executionTrace ? { ...row,
      executionTrace: { ...row.executionTrace, liveMessages: mergeCodexExecutionMessages(trace, [trace[1]]) },
    } : row);
    expect(transcript(loaded, true)).toMatch(/FirstSameSecondSameThirdDone$/);
    expect(transcript(loaded, false)).toMatch(/SameSameDone$/);
  });

  it("keeps the notice between tools when replay starts after a steer and an older page is prepended", () => {
    const history = { delivery: "core", revision: "r" } as const;
    const input = (segmentIndex: number) => ({ role: "user", content: "Input" + segmentIndex,
      historyId: "input-" + segmentIndex, presentation: { executionTrace: { turnId: "t", segmentIndex } } });
    const tool = (id: string) => ({ type: "tool_call", turnId: "t", toolCall: { id, name: "shell", arguments: {} } });
    const notice = { type: "text_chunk", isAsyncNotice: true, itemId: "n", turnId: "t", text: "Alert" };
    const page = restoreSessionHistoryPage({ history, messages: [input(1),
      { role: "assistant", content: "Alert", presentation: { nativeMessageId: "codex-trace:t:agent:n" } },
    ], events: [tool("before"), notice, tool("after"), notice] });
    const older = restoreSessionHistoryPage({ history, messages: [input(0)] });
    const rows = mergePaginatedSessionHistory(page, older, "older");
    const live = rows.at(-2)!.executionTrace!.liveMessages!;
    const reconciled = reconcileCodexExecutionSegments(rows, live.map(row => ({ ...row,
      presentation: { executionTrace: { turnId: "t", segmentIndex: 1 } },
    })));
    const text = transcript(reconciled, true);
    expect(text.match(/Alert/g)).toHaveLength(1);
    expect(text).toMatch(/Input0.*Input1.*运行了命令Alert运行了命令/);
  });

  it("shows final timing without loading the trace or repeating the total above a steer", () => {
    const loadTrace = vi.fn(async () => []);
    const segment = (index: number) => renderToStaticMarkup(<CodexExecutionTrace
      trace={{ turnId: "native", revision: "rev", segmentIndex: index }}
      boundary={index === 0 ? "steer" : undefined} durationMs={197_000}
      loadTrace={loadTrace} loadToolResult={vi.fn()} renderContent={text => text}
      runtimeProgress={[]} nativeSubagents={{}} autoLoad
    />);
    expect(segment(0)).toContain("执行过程");
    expect(segment(0)).not.toContain("已工作");
    expect(segment(1)).toContain("已工作 3 分 17 秒");
    expect(loadTrace).not.toHaveBeenCalled();
  });

  it.each([
    { revision: "live:turn-1", liveMessages: [] },
    { revision: "live:turn-1", liveMessages: [{
      id: "thinking", role: "assistant" as const, content: "", timestamp: 1,
      presentation: { reasoning: [{ itemId: "r", sectionIndex: 0, text: "根据用户回复继续" }] },
    }] },
    { revision: "rev-1", historyItemKeys: [] },
    { revision: "rev-1", historyItemKeys: ["reasoning:r:0"] },
  ])("omits a completed trace with no visible activity: %j", (trace) => {
    const loadTrace = vi.fn(async () => []);
    const html = renderToStaticMarkup(<CodexExecutionTrace
      trace={{ turnId: "turn-1", ...trace }} loadTrace={loadTrace} loadToolResult={vi.fn()}
      renderContent={text => text} runtimeProgress={[]} nativeSubagents={{}}
    />);
    expect(html).toBe("");
    expect(loadTrace).not.toHaveBeenCalled();
  });

  it.each(["tool:call-1", "agent:commentary-1"])("preserves unloaded history with visible activity: %s", (key) => {
    const loadTrace = vi.fn(async () => []);
    const html = renderToStaticMarkup(<CodexExecutionTrace
      trace={{ turnId: "turn-1", revision: "rev-1", historyItemKeys: ["reasoning:r:0", key] }}
      loadTrace={loadTrace} loadToolResult={vi.fn()}
      renderContent={text => text} runtimeProgress={[]} nativeSubagents={{}}
    />);
    expect(html).toContain("执行过程");
    expect(html).not.toContain("已工作");
    expect(loadTrace).not.toHaveBeenCalled();
  });

  it.each(["started", "interacted", "completed"])("preserves a completed trace containing only %s child task activity", (kind) => {
    const html = renderToStaticMarkup(<CodexExecutionTrace
      trace={{ turnId: "turn-1", revision: "rev-1", historyItemKeys: [], liveMessages: [{
        id: "child-activity", role: "assistant", content: "", timestamp: 1, toolCalls: [{
          id: "child-activity", name: "codex:subagentActivity",
          arguments: { kind, agentThreadId: "child-thread", agentPath: "/root/question_card_ui" }, result: "",
        }],
      }] }}
      loadTrace={vi.fn(async () => [])} loadToolResult={vi.fn()}
      renderContent={text => text} runtimeProgress={[]} nativeSubagents={{}}
    />);
    expect(html).toContain("已工作");
  });

  it("collapses completed history without requesting trace data", () => {
    const loadTrace = vi.fn(async () => []);
    const html = renderToStaticMarkup(createElement(CodexExecutionTrace, {
      trace: { turnId: "turn-1", revision: "rev-1" },
      loadTrace,
      loadToolResult: vi.fn(),
      renderContent: (text: string) => text,
      runtimeProgress: [],
      nativeSubagents: {},
    }));

    expect(loadTrace).not.toHaveBeenCalled();
    expect(html).toContain("执行过程");
    expect(html).not.toContain("已工作");
    expect(html).toContain("execution-trace__summary");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("execution-trace__timeline");
  });

  it("shows an inline session loader on the first auto-load frame", () => {
    const loadTrace = vi.fn(async () => []);
    const html = renderToStaticMarkup(createElement(CodexExecutionTrace, {
      trace: { turnId: "turn-latest", revision: "rev-latest" },
      loadTrace,
      loadToolResult: vi.fn(),
      renderContent: (text: string) => text,
      runtimeProgress: [],
      nativeSubagents: {},
      autoLoad: true,
      isRunning: true,
    }));

    expect(loadTrace).not.toHaveBeenCalled();
    expect(html).toContain('class="execution-trace__status"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("正在加载执行过程");
    expect(html).not.toContain("查看执行过程");
    expect(html).toContain("execution-trace__summary");
    expect(html).toContain("已工作 0 秒");
  });

  it("uses the authoritative time on the first loading frame", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(500_000);
    try {
      const html = renderToStaticMarkup(<CodexExecutionTrace
        trace={{ turnId: "running", revision: "current" }}
        isRunning autoLoad runStartedAt={380_000}
        loadTrace={vi.fn(async () => [])} loadToolResult={vi.fn()} renderContent={text => text}
        runtimeProgress={[]} nativeSubagents={{}}
      />);
      expect(html).toContain("已工作 2 分 0 秒");
      expect(html).toContain("正在加载执行过程");
      expect(html).toContain("execution-trace__icon");
      expect(html).not.toContain("正在处理这条消息");
    } finally { now.mockRestore(); }
  });

  it("loads on demand, reuses loaded messages, and exposes retry state", () => {
    expect(source).toContain("onClick={() => void ensureLoaded().catch(() => undefined)}");
    expect(source).toContain("if (!force && liveMessages.length > 0) return liveMessages");
    expect(source).toContain("if (pendingRef.current) return pendingRef.current");
    expect(source).toContain("setMessages(current => loaded ?? current ?? [])");
    expect(source).toContain("重新加载执行过程");
    expect(source).not.toContain("codexExecutionItemCount");
  });

  it("renders live execution immediately without requesting a trace snapshot", () => {
    const loadTrace = vi.fn(async () => []);
    const html = renderToStaticMarkup(createElement(CodexExecutionTrace, {
      trace: {
        turnId: "turn-1",
        revision: "live:turn-1",
        liveMessages: [{
          id: "live-tool",
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call-1", name: "shell", arguments: { command: "pwd" }, result: "/repo" }],
          timestamp: 1,
        }],
      },
      loadTrace,
      loadToolResult: vi.fn(),
      renderContent: (text: string) => text,
      runtimeProgress: [],
      nativeSubagents: {},
      isRunning: true,
    }));

    expect(loadTrace).not.toHaveBeenCalled();
    expect(html).toContain("execution-trace__timeline");
    expect(html).toContain("运行了命令");
    expect(html).not.toContain("pwd");
    expect(html).not.toContain("查看执行过程");
  });

  it("renders commentary text inside the execution timeline", () => {
    const html = renderToStaticMarkup(createElement(ExecutionTraceContent, {
      messages: [{
        id: "commentary-1",
        role: "assistant",
        content: "正在检查项目文件",
        presentation: { agentMessagePhase: "commentary" },
        timestamp: 1,
      }],
      renderContent: (text: string) => text,
      runtimeProgress: [],
      nativeSubagents: {},
      onLoadResult: vi.fn(),
    }));

    expect(html).toContain("execution-trace__commentary");
    expect(html).toContain("正在检查项目文件");
  });

  it("groups adjacent terminal calls without restoring the outer trace disclosure", () => {
    const html = renderToStaticMarkup(createElement(ExecutionTraceContent, {
      messages: [{
        id: "terminal-tools",
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "call-1", name: "shell", arguments: { command: "pwd" }, result: "/repo" },
          { id: "call-2", name: "shell", arguments: { command: "git status" }, result: "clean" },
        ],
        timestamp: 1,
      }],
      renderContent: (text: string) => text,
      runtimeProgress: [],
      nativeSubagents: {},
      onLoadResult: vi.fn(),
    }));

    expect(html.match(/class="execution-activity-block"/g)).toHaveLength(1);
    expect(html).toContain("运行了命令");
    expect(html).toContain("2 项");
    expect(html).not.toContain("execution-trace__load");
    expect(html).not.toContain("执行过程 ·");
  });

  it("auto-loads only the active trace and refreshes visible rows", () => {
    expect(source).toContain("refreshSignal = 0");
    expect(source).toContain("autoLoad = false");
    expect(source).toContain("if (!needsHistory) return");
    expect(source).toContain("if (!expanded || error || (!hasMessages && !autoLoad) || refreshSignal === 0) return");
    expect(source).toContain("void ensureLoaded(true)");
  });

  it("renders each compaction between its surrounding progress in live and restored history", () => {
    const turnId = "turn-1";
    const owner = { executionTrace: { turnId, segmentIndex: 0 } };
    const checkpoint = (id: string) => ({
      role: "assistant", name: "__compaction_checkpoint__", historyId: `context-compaction:${id}`,
      content: '{"summary":"上下文已压缩"}', presentation: owner,
    });
    const timeline = ["开始排查", "继续排查", "核对完成"];
    const comment = (index: number) => ({
      historyId: `codex-trace:${turnId}:agent:message-${index}`,
      role: "assistant", content: timeline[index],
      presentation: { ...owner, agentMessagePhase: "commentary" as const },
    });
    const progressEvents = ["one", "two"].flatMap((itemId, index) => [{
      type: "text_chunk", turnId, itemId: `message-${index}`, text: timeline[index], messagePhase: "commentary" as const,
    }, {
      type: "runtime_progress", turnId, itemId, progressId: "context-compaction", status: "completed", label: "上下文已压缩",
    }]);
    const core = restoreSessionHistoryPage({
      history: { revision: "r1", delivery: "core" },
      messages: [
        { ...checkpoint("manual"), presentation: undefined },
        { role: "user", content: "排查问题", historyId: "user", presentation: owner },
        checkpoint("one"), checkpoint("two"),
      ],
      events: [...progressEvents, {
        type: "text_chunk", turnId, itemId: "message-2", text: timeline[2], messagePhase: "commentary",
      }],
    });
    const visible = groupSessionExecutionMessages(core, true);
    expect(visible.map(message => message.id)).toEqual(["context-compaction:manual", "user", "codex-execution-trace:turn-1"]);
    const live = visible.find(message => message.executionTrace)?.executionTrace?.liveMessages ?? [];
    const history = restoreCodexExecutionTrace({
      history: { revision: "r1", delivery: "trace" },
      messages: [comment(0), checkpoint("one"), comment(1), checkpoint("two"), comment(2)],
    });
    for (const messages of [live, history, mergeCodexExecutionMessages(history, live)]) {
      const html = renderToStaticMarkup(<ExecutionTraceContent messages={messages}
        renderContent={text => text} runtimeProgress={[]} nativeSubagents={{}} />);
      const first = html.indexOf("上下文已压缩");
      const last = html.lastIndexOf("上下文已压缩");
      expect(html.match(/上下文已压缩/g)).toHaveLength(2);
      expect(html.indexOf(timeline[0])).toBeLessThan(first);
      expect(first).toBeLessThan(html.indexOf(timeline[1]));
      expect(html.indexOf(timeline[1])).toBeLessThan(last);
      expect(last).toBeLessThan(html.indexOf(timeline[2]));
    }
  });

  it("reconciles native history silently alongside already recovered live commentary", () => {
    const html = renderToStaticMarkup(createElement(CodexExecutionTrace, {
      trace: { turnId: "turn-1", revision: "persisted-revision", liveMessages: [{
        id: "commentary", role: "assistant", content: "Checking files",
        presentation: { agentMessagePhase: "commentary" }, timestamp: 1,
      }] },
      loadTrace: vi.fn(async () => []), loadToolResult: vi.fn(),
      renderContent: (text: string) => text, runtimeProgress: [], nativeSubagents: {}, autoLoad: true,
      isRunning: true,
    }));
    expect(html).not.toContain("正在加载执行过程");
    expect(html).toContain("Checking files");
  });

  it("keeps a live reasoning preview visible while its persisted history is loading", () => {
    const html = renderToStaticMarkup(<CodexExecutionTrace
      trace={{ turnId: "thinking-turn", revision: "persisted-revision", liveMessages: [{
        id: "reasoning", role: "assistant", content: "", timestamp: 1,
        presentation: { reasoning: [{ itemId: "reasoning", sectionIndex: 0, text: "核对会话历史" }] },
      }] }}
      loadTrace={vi.fn(async () => [])} loadToolResult={vi.fn()} renderContent={text => text}
      runtimeProgress={[]} nativeSubagents={{}} autoLoad isRunning
    />);

    expect(html).toContain("核对会话历史");
    expect(html).toContain("execution-activity-block__preview--active");
    expect(html).not.toContain("正在加载执行过程");
  });

  it("keeps recovered completed progress collapsed even for the latest auto-loaded turn", () => {
    const loadTrace = vi.fn(async () => []);
    const html = renderToStaticMarkup(<CodexExecutionTrace
      trace={{ turnId: "done", revision: "rev", liveMessages: [{
        id: "progress", role: "assistant", content: "Checking files",
        presentation: { agentMessagePhase: "commentary" }, timestamp: 1,
      }] }}
      loadTrace={loadTrace} loadToolResult={vi.fn()} renderContent={text => text}
      runtimeProgress={[]} nativeSubagents={{}} autoLoad durationMs={565_000}
    />);
    expect(html).toContain("已工作 9 分 25 秒");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("Checking files");
    expect(html).not.toContain("execution-trace__timeline");
    expect(loadTrace).not.toHaveBeenCalled();
  });

  it("removes invisible rows and boundary newlines while preserving empty tool results", () => {
    const renderContent = vi.fn((text: string) => text);
    const html = renderToStaticMarkup(<ExecutionTraceContent
      messages={[
        { id: "empty", role: "assistant", content: "", timestamp: 1 },
        { id: "spaces", role: "assistant", content: "\n  ", timestamp: 2,
          presentation: { agentMessagePhase: "commentary", reasoning: [{ sectionIndex: 0, text: " " }] } },
        { id: "tool", role: "assistant", content: "", timestamp: 3,
          toolCalls: [{ id: "call", name: "shell", arguments: { command: "pwd" }, result: "" }] },
        { id: "text", role: "assistant", content: "\n\n检查完成\n\n", timestamp: 4,
          presentation: { agentMessagePhase: "commentary" } },
      ]}
      renderContent={renderContent} runtimeProgress={[]} nativeSubagents={{}} onLoadResult={vi.fn()}
    />);
    expect(html.match(/class="execution-trace__item"/g)).toHaveLength(2);
    expect(html).toContain("运行了命令");
    expect(html).not.toContain("pwd");
    expect(html).not.toContain('aria-busy="true"');
    expect(renderContent).toHaveBeenCalledWith("检查完成");
  });
});

describe("Codex resumed execution display", () => {
  const live = {
    id: "codex-trace:turn-1:agent:progress", role: "assistant" as const,
    content: "Original request progress", timestamp: 1,
    presentation: { agentMessagePhase: "commentary" as const },
  };
  const render = (segmentIndex: number, revision: string, historyItemKeys?: string[]) => renderToStaticMarkup(
    <CodexExecutionTrace trace={{ turnId: "turn-1", revision, segmentIndex, historyItemKeys, liveMessages: [live] }}
      loadTrace={vi.fn().mockResolvedValue([])} loadToolResult={vi.fn()} renderContent={text => text}
      runtimeProgress={[]} nativeSubagents={{}} autoLoad isRunning />,
  );

  it("waits for native ownership before displaying a run replay beneath a follow-up", () => {
    const html = render(1, "rev");
    expect(html).toContain("正在加载执行过程");
    expect(html).not.toContain(live.content);
    expect(render(1, "rev", ["agent:" + live.id])).toContain(live.content);
  });

  it("shows an initial segment and a fresh live turn immediately", () => {
    expect(render(0, "rev")).toContain(live.content);
    expect(render(1, "live:turn-1")).toContain(live.content);
  });
});
