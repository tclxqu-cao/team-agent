import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { renderAssistantText } from "../chat/ChatView";
import { codexAnnotationScopes, type AnnotationScope } from "../../lib/messages/codex-annotations";
import type { ChatMessage } from "../../stores/agentStore";

const render = (content: string, scope?: AnnotationScope) =>
  renderToStaticMarkup(renderAssistantText(content, vi.fn(), scope));

describe("assistant Markdown", () => {
  it("renders the changed-file list without requiring line numbers", () => {
    const files = [
      "packages/shared/src/workspace-ui/lib/messages/markdown-links.ts",
      "packages/shared/src/workspace-ui/components/chat/ChatView.tsx",
      "packages/shared/src/workspace-ui/components/messages/AssistantMarkdown.test.tsx",
    ];
    const content = "**修改文件**\n" + files.map(path => `- [${path.split("/").at(-1)}](${path})`).join("\n");
    const html = renderToStaticMarkup(renderAssistantText(content, vi.fn(), undefined, "/repo"));
    expect(html.match(/class="chat-message-artifact-link"/g)).toHaveLength(3);
    for (const path of files) {
      expect(html).toContain(`title="/repo/${path}"`);
      expect(html).toContain(`aria-label="打开来源文件 ${path.split("/").at(-1)}"`);
    }
    expect(html).not.toContain("](packages/");
    expect(render(content)).not.toContain("chat-message-artifact-link");
  });

  it("leaves examples, unsafe paths and ordinary web links out of file previews", () => {
    const content = [
      "```markdown", "[示例](src/main.ts)", "```",
      "[越界](../main.ts) [协议](custom:src/main.ts) [网站](https://example.org/src/main.ts)",
    ].join("\n");
    const html = renderToStaticMarkup(renderAssistantText(content, vi.fn(), undefined, "/repo"));
    expect(html).toContain("[示例](src/main.ts)");
    expect(html).toContain('href="https://example.org/src/main.ts"');
    expect(html).not.toContain("chat-message-artifact-link");
  });

  it("renders relative source links in a list at the referenced workspace lines", () => {
    const files = [
      ["finance/controller/FinanceController.java", 116],
      ["finance/service/impl/FinanceServiceImpl.java", 231],
      ["resources/mapping/mysql/datareport/FlightPostDAO.xml", 62],
    ] as const;
    const content = files.map(([path, line]) =>
      `- [${path.split("/").at(-1)}:${line}](business/${path}#L${line})`).join("\n");
    const html = renderToStaticMarkup(renderAssistantText(content, vi.fn(), undefined, "/repo"));
    expect(html.match(/class="chat-message-artifact-link"/g)).toHaveLength(3);
    for (const [path, line] of files) {
      expect(html).toContain(`title="/repo/business/${path}:${line}"`);
      expect(html).toContain(`aria-label="预览 ${path.split("/").at(-1)}:${line}，第 ${line} 行"`);
    }
    expect(html).not.toContain("](business/");
  });

  it("resolves line ranges and line-column references using the workspace separator", () => {
    const text = "[范围](./src/main.ts#L8-L12) [列](src/main.ts:20:4)";
    const html = renderToStaticMarkup(renderAssistantText(text, vi.fn(), undefined, "C:\\repo"));
    expect(html).toContain('title="C:\\repo\\src\\main.ts:8"');
    expect(html).toContain('title="C:\\repo\\src\\main.ts:20"');
  });

  it("requires a workspace and a safe relative path for source previews", () => {
    expect(render("[代码](src/main.ts#L8)")).not.toContain("chat-message-artifact-link");
    const text = "[越界](../main.ts#L8) [协议](custom:src/main.ts#L8) [无效](src/main.ts#L0)";
    expect(renderToStaticMarkup(renderAssistantText(text, vi.fn(), undefined, "/repo"))).not.toContain("chat-message-artifact-link");
  });

  it("renders headings, emphasis around Chinese-adjacent code, links, tables and lists together", () => {
    const html = render([
      "已在当前分支**`指标库建设1217`**上完成。**[查看报告](/tmp/report.md)**。",
      "## 一、功能实现情况",
      "| 模块 | 已实现功能 |",
      "|---|---|",
      "| **并发控制** | **`Redis`** |",
      "## 二、规则",
      "- **保留**记录",
      "- [说明](https://example.org)",
    ].join("\n"));
    expect(html).toContain("<h2>一、功能实现情况</h2>");
    expect(html).toMatch(/<strong><code[^>]*>指标库建设1217<\/code><\/strong>/);
    expect(html).toContain('aria-label="打开交付物 查看报告"');
    expect(html).toContain("<table>");
    expect(html).toContain("<ul><li><strong>保留</strong>记录</li>");
    expect(html).toContain('href="https://example.org"');
    expect(html).not.toMatch(/##|\*\*/);
  });

  it("renders inbox-item markers as a card and keeps code examples literal", () => {
    const html = render([
      '::inbox-item{title="已完成" summary="共 323 篇"}',
      "",
      "```text",
      '::inbox-item{title="示例"}',
      "```",
    ].join("\n"));

    expect(html).toContain('<aside class="chat-inbox-item" role="note">');
    expect(html).toContain('<strong class="chat-inbox-item-title">已完成</strong>');
    expect(html).toContain('<span class="chat-inbox-item-summary">共 323 篇</span>');
    expect(html).toContain("::inbox-item{title=");
    expect(html).not.toContain('::inbox-item{title="已完成"');
  });

  it("keeps nested lists, quotations, escaped markers and literal code safe", () => {
    const html = render('### 任务\n3. ~~过期~~\n   - [x] 完成\n\n> \\*原文\\*\n\n<script>evil()</script>\n\n[危险](javascript:alert(1))');
    expect(html).toContain("<h3>任务</h3>");
    expect(html).toContain('<ol start="3">');
    expect(html).toContain('<input type="checkbox"');
    expect(html).toContain("<del>过期</del>");
    expect(html).toContain("<blockquote>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toMatch(/<script|href="javascript/);
  });
});

const user = (id: string, content: string): ChatMessage => ({ id, role: "user", content, timestamp: 1 });
const assistant = (id: string): ChatMessage => ({ id, role: "assistant", content: "", timestamp: 1 });
function request(id: string) {
  const items = [{ id, text: "选中的句子 " + id, annotation: "补充说明 " + id }, { text: "第二条" }];
  return ["# Response annotations:", "Instructions", "<response-annotations>", JSON.stringify(items),
    "</response-annotations>", "## My request for Codex:", "按批注修改"].join("\n");
}

describe("Codex Desktop response annotations", () => {
  it("resolves repeated indexes by ID, and index-only markers within the same request", () => {
    const scopes = codexAnnotationScopes([
      user("a", request("a")), assistant("one"), user("b", request("b")), assistant("two"),
      user("c", "下一轮"), assistant("three"),
    ]);
    expect(scopes.get("a")?.request).toBe("按批注修改");
    expect(scopes.get("one")?.byId.has("b")).toBe(false);
    const html = render('说明。:codex-annotation{index="1" id="a"}:codex-annotation{index="1" id="b"}:codex-annotation{index="2"}', scopes.get("two"));
    expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(3);
    expect(html).toContain("选中的句子 a");
    expect(html).toContain("补充说明 b");
    expect(html).toContain("第二条");
    expect(html).not.toContain(":codex-annotation{");
    expect(render(':codex-annotation{index="1" id="missing"}', scopes.get("two"))).not.toContain("选中的句子");
    expect(render(':codex-annotation{index="1"}', scopes.get("three"))).not.toContain("选中的句子");
  });

  it("never hides malformed user context and keeps examples in code literal", () => {
    const bad = request("x").replace("[{", "{");
    expect(codexAnnotationScopes([user("bad", bad)]).size).toBe(0);
    const marker = ':codex-annotation{index="1" id="abc"}';
    const html = render([`\`${marker}\``, "```markdown", "## **示例**", marker, "```"].join("\n"));
    expect(html.match(/:codex-annotation\{/g)).toHaveLength(2);
    expect(html).toContain("## **示例**");
    expect(html).not.toContain('aria-haspopup="dialog"');
  });
});
