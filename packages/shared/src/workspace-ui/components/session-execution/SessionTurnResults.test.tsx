import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import SessionTurnResults from "./SessionTurnResults";
import { restoreSessionHistoryPage } from "../../lib/session-history/session-history";
import { sessionTurnResults } from "../../lib/session-execution/session-turn-results";
import { groupSessionExecutionMessages } from "../../lib/session-execution/session-execution-trace";
import MessageArtifactLink from "../messages/MessageArtifactLink";
import { renderAssistantText } from "../chat/ChatView";

describe("turn artifact actions", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reuses a cached file summary when a later turn reuses the call ID and fails", () => {
    const messages = restoreSessionHistoryPage({ agentType: "workbuddy", messages: [
      { role: "user", content: "first" },
      { role: "assistant", content: "", toolCalls: [{ id: "1", name: "Edit", arguments: { file_path: "/repo/a.ts" },
        fileChanges: [{ path: "/repo/a.ts", kind: "update", lineStats: { added: 8, removed: 2 } }] }] },
      { role: "tool", content: "ok", toolCallId: "1" },
      { role: "assistant", content: "done" },
      { role: "user", content: "second" },
      { role: "assistant", content: "", toolCalls: [{ id: "1", name: "Edit", arguments: { file_path: "/repo/b.ts" } }] },
      { role: "tool", content: "failed", toolCallId: "1", isError: true },
      { role: "assistant", content: "failed" },
    ] });
    const [first, second] = sessionTurnResults(groupSessionExecutionMessages(messages, false), false).map(turn =>
      renderToStaticMarkup(createElement(SessionTurnResults, { turn, onLoadResult: vi.fn() })));
    expect(first).toContain("a.ts");
    expect(first).toContain("+8");
    expect(first).not.toContain("查看本轮文件改动");
    expect(second).toBe("");
  });

  it.each([true, false])("renders cached Codex changes directly, including a known empty index (edited=%s)", edited => {
    const messages = restoreSessionHistoryPage({
      history: { delivery: "core", revision: "rev" },
      messages: [
        { role: "user", content: "request", presentation: { executionTrace: {
          turnId: "t", segmentIndex: 0,
          fileChanges: edited ? [{ itemId: "patch", byteSize: 500,
            changes: [{ path: "/repo/cached.ts", kind: "update", lineStats: { added: 3, removed: 1 } }],
          }] : [],
        } } },
        { role: "user", content: "steer", presentation: { executionTrace: { turnId: "t", segmentIndex: 1 } } },
        { role: "assistant", content: "done" },
      ],
    });
    const [turn] = sessionTurnResults(groupSessionExecutionMessages(messages, false), false);
    const onLoadResult = vi.fn();
    const html = renderToStaticMarkup(createElement(SessionTurnResults, {
      turn, onLoadResult, onOpenArtifact: vi.fn(),
    }));
    expect(html).not.toContain("查看本轮文件改动");
    if (edited) {
      expect(html).toContain('aria-label="打开来源文件 cached.ts"');
      expect(html).toContain('aria-label="查看改动 cached.ts"');
      expect(html).toContain("+3");
      expect(html).toContain("−1");
    } else expect(html).toBe("");
    expect(onLoadResult).not.toHaveBeenCalled();
  });

  it.each([false, true])("shows known artifacts without reading a trace (deliverablesOnly=%s)", deliverablesOnly => {
    const onLoadResult = vi.fn();
    const html = renderToStaticMarkup(createElement(SessionTurnResults, {
      turn: {
        footerId: "reply",
        messages: [
          { id: "trace", role: "assistant", content: "", executionTrace: { turnId: "turn", revision: "rev" } },
          { id: "reply", role: "assistant", content: "[报告](/work/report.pdf)" },
        ],
      },
      deliverablesOnly, onLoadResult, onOpenArtifact: vi.fn(),
    }));
    expect(html).toContain("报告");
    expect(html).not.toContain("查看本轮文件改动");
    expect(html).not.toContain("正在读取");
    expect(onLoadResult).not.toHaveBeenCalled();
  });

  it.each([
    { turnId: "legacy", revision: "rev" },
    { turnId: "tool", revision: "rev", historyItemKeys: ["tool:patch"] },
    { turnId: "live", revision: "live:1" },
    { turnId: "text", revision: "rev", historyItemKeys: ["message:answer"] },
  ])("skips file lookup for $turnId turns", trace => {
    const html = renderToStaticMarkup(createElement(SessionTurnResults, {
      turn: { footerId: "reply", messages: [{ id: "trace", role: "assistant", content: "", executionTrace: trace }] },
      onLoadResult: vi.fn(), onOpenArtifact: vi.fn(),
    }));
    expect(html).toBe("");
  });

  it.each(["![预览]", "![]\n"])("renders a base64 image in assistant text after %j", (marker) => {
    const src = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
    const html = renderToStaticMarkup(renderAssistantText(`前文\n${marker}(${src})\n后文`));
    expect(html).toContain(`<img src="${src}"`);
    expect(html).toContain('class="chat-message-media__image"');
    expect(html).not.toContain(`(${src})`);
    expect(html).toContain("后文");
  });

  it("leaves SVG data URLs and image syntax inside code as text", () => {
    const html = renderToStaticMarkup(renderAssistantText([
      "![](data:image/svg+xml;base64,PHN2Zy8+)",
      "[链接](data:image/png;base64,AA==)",
      "`![](data:image/png;base64,AA==)`",
      "```markdown\n![]\n(data:image/png;base64,AA==)\n```",
    ].join("\n")));
    expect(html).not.toContain("<img");
    expect(html).not.toContain("href=\"data:");
    expect(html).toContain("data:image/svg+xml;base64,PHN2Zy8+");
  });

  it("renders a workbook source as a file button with its original cell reference", () => {
    const citation = ':codex-file-citation{path="/work/report.xlsx" purpose="source" artifact_kind="workbook" sheet="汇总" range="C27"}';
    const html = renderToStaticMarkup(renderAssistantText(`数据见 ${citation}。`, vi.fn()));
    expect(html).toContain('aria-label="打开来源文件 report.xlsx · 汇总!C27"');
    expect(html).toContain('title="/work/report.xlsx"');
    expect(html).not.toContain("codex-file-citation");
    expect(renderToStaticMarkup(renderAssistantText(citation))).toContain("report.xlsx · 汇总!C27");
  });

  it.each(["report.pdf", "report.docx"])("shows file manager and application selection for %s", file => {
    vi.stubGlobal("window", { agentApi: { artifactFileAction: vi.fn() } });
    const html = renderToStaticMarkup(createElement(SessionTurnResults, {
      turn: {
        footerId: "message",
        messages: [{ id: "message", role: "assistant", content: `[交付报告](/work/outputs/${file})` }],
      },
      onLoadResult: vi.fn(),
      onOpenArtifact: vi.fn(),
    }));
    expect(html).toContain('aria-label="交付物操作 交付报告"');
    expect(html).toContain('aria-label="在文件管理器中显示"');
    expect(html).toContain('aria-label="打开方式…"');
    expect(html.match(/class="artifact-file-actions"/g)).toHaveLength(1);
    const inline = renderToStaticMarkup(createElement(MessageArtifactLink, {
      path: `/work/outputs/${file}`, label: "交付报告", onOpen: vi.fn(), children: "交付报告",
    }));
    expect(inline).toContain('aria-label="打开交付物 交付报告"');
    expect(inline).not.toContain('class="artifact-file-actions"');
  });

  it("offers file preview and diff disclosure separately on a changed-file row", () => {
    vi.stubGlobal("window", { agentApi: { artifactFileAction: vi.fn() } });
    const html = renderToStaticMarkup(createElement(SessionTurnResults, {
      turn: {
        footerId: "message",
        messages: [{
          id: "message", role: "assistant", content: "已生成图表",
          toolCalls: [{ id: "write", name: "write_file", arguments: { file_path: "/work/collection.html" }, result: "ok" }],
        }],
      },
      onLoadResult: vi.fn(),
      onOpenArtifact: vi.fn(),
    }));
    expect(html).toMatch(/class="chat-message-artifact-link"[^>]*aria-label="打开来源文件 collection\.html"/);
    expect(html).toMatch(/aria-expanded="false"[^>]*aria-label="查看改动 collection\.html"/);
    expect(html).toContain('aria-label="在文件管理器中显示"');
    expect(html).toContain('aria-label="打开方式…"');
  });

  it("exposes the actual changed line alongside a Java file and in a source citation", () => {
    const path = "/work/NotifyService.java";
    const html = renderToStaticMarkup(createElement(SessionTurnResults, {
      turn: { footerId: "message", messages: [{
        id: "message", role: "assistant", content: "已修改回调",
        toolCalls: [{ id: "patch", name: "apply_patch", result: "ok", arguments: {
          changes: [{ path, kind: "update", diff: "@@ -91,2 +91,2 @@\n context\n-old\n+new" }],
        } }],
      }] },
      onLoadResult: vi.fn(), onOpenArtifact: vi.fn(),
    }));
    expect(html).toMatch(/class="chat-message-artifact-link"[^>]*title="\/work\/NotifyService\.java:92"[^>]*aria-label="预览 NotifyService\.java，第 92 行"/);
    expect(html).toContain(">L92</small>");
    const inline = renderToStaticMarkup(renderAssistantText(`[回调](${path}:92)`, vi.fn()));
    expect(inline).toContain('aria-label="预览 回调，第 92 行"');
    expect(inline).toContain(">L92</small>");
  });
});
