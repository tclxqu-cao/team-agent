import { describe, expect, it } from "vitest";
import { parseMarkdownLinks, parseRichInlineTokens } from "./markdown-links";

describe("parseMarkdownLinks", () => {
  it("makes OpenCode home paths clickable in inline code and plain text", () => {
    const path = "~/story-to-handdrawn-video/series/llm-daily/ep01_final.mp4";
    for (const raw of [path, `\`${path}\``]) {
      expect(parseRichInlineTokens(`成片：${raw}。`)).toEqual([
        { type: "text", value: "成片：" },
        { type: "artifact", label: path, path, raw },
        { type: "text", value: "。" },
      ]);
    }
    expect(parseRichInlineTokens("[成片](~/videos/demo.mp4)")[0]).toMatchObject({ type: "artifact", path: "~/videos/demo.mp4" });
  });

  it("previews media URLs with query strings while ordinary URLs stay links", () => {
    const path = "https://example.com/demo.MP4?token=abc#t=3";
    for (const raw of [path, `\`${path}\``, `[视频](${path})`]) {
      expect(parseRichInlineTokens(raw)[0]).toMatchObject({ type: "artifact", path });
    }
    expect(parseRichInlineTokens("https://example.com/docs")[0]).toMatchObject({ type: "link" });
    expect(parseRichInlineTokens("HTTPS://example.com/demo.MP4")[0]).toMatchObject({ type: "artifact" });
    expect(parseRichInlineTokens("ftp://example.com/demo.mp4")).toEqual([{ type: "text", value: "ftp://example.com/demo.mp4" }]);
    expect(parseRichInlineTokens("`ffmpeg -i video.mp4`")[0]).toEqual({ type: "code", value: "ffmpeg -i video.mp4" });
  });

  it("preserves code paths with spaces and adjacent multiple deliverables", () => {
    expect(parseRichInlineTokens("`/tmp/My Video/demo.mp4` 与 /tmp/demo.pdf").filter((token) => token.type === "artifact")).toEqual([
      { type: "artifact", label: "/tmp/My Video/demo.mp4", path: "/tmp/My Video/demo.mp4", raw: "`/tmp/My Video/demo.mp4`" },
      { type: "artifact", label: "/tmp/demo.pdf", path: "/tmp/demo.pdf", raw: "/tmp/demo.pdf" },
    ]);
  });
  it("turns Chinese Markdown labels into links and preserves surrounding text", () => {
    const href = "http://git.17usoft.com/refund/merge_requests/new?merge_request%5Bsource_branch%5D=feature_req_326875&merge_request%5Btarget_branch%5D=develop";

    expect(parseMarkdownLinks(`请点击[创建目标为 develop 的 Merge Request](${href})。`)).toEqual([
      { type: "text", value: "请点击" },
      { type: "link", label: "创建目标为 develop 的 Merge Request", href },
      { type: "text", value: "。" },
    ]);
  });

  it("keeps unsupported protocols as plain text", () => {
    const text = "[不要点击](javascript:alert(1))";
    expect(parseMarkdownLinks(text)).toEqual([{ type: "text", value: text }]);
  });

  it("supports multiple secure links in one line", () => {
    expect(parseMarkdownLinks("[文档](https://example.com/docs) 与 [工单](http://example.com/ticket)")).toEqual([
      { type: "link", label: "文档", href: "https://example.com/docs" },
      { type: "text", value: " 与 " },
      { type: "link", label: "工单", href: "http://example.com/ticket" },
    ]);
  });

  it("parses absolute artifact paths and trailing line numbers", () => {
    expect(parseMarkdownLinks("交付物：[报告](/Users/caoqu/project/outputs/report.pdf) 与 [源码](/Users/caoqu/project/src/main.ts:120)"))
      .toEqual([
        { type: "text", value: "交付物：" },
        {
          type: "artifact",
          label: "报告",
          path: "/Users/caoqu/project/outputs/report.pdf",
          raw: "[报告](/Users/caoqu/project/outputs/report.pdf)",
        },
        { type: "text", value: " 与 " },
        {
          type: "artifact",
          label: "源码",
          path: "/Users/caoqu/project/src/main.ts",
          line: 120,
          raw: "[源码](/Users/caoqu/project/src/main.ts:120)",
        },
      ]);
  });

  it("supports spaces in an absolute artifact path", () => {
    expect(parseMarkdownLinks("[演示文稿](/Users/caoqu/My Project/demo deck.pptx)")).toEqual([{
      type: "artifact",
      label: "演示文稿",
      path: "/Users/caoqu/My Project/demo deck.pptx",
      raw: "[演示文稿](/Users/caoqu/My Project/demo deck.pptx)",
    }]);
  });

  it.each([":92", ":92:4", ":92-94", "#L92", "#L92-L94"])("preserves the Java reference line in %s", suffix => {
    const path = "/work/NotifyService.java";
    const inline = `[通知代码](${path}${suffix})`;
    const quoted = `\`${path}${suffix}\``;
    for (const raw of [inline, quoted, path + suffix]) {
      expect(parseRichInlineTokens(raw)).toEqual([expect.objectContaining({ type: "artifact", path, line: 92, raw })]);
    }
  });

  it("parses a code-styled artifact label with whitespace before the absolute path", () => {
    const raw = "[`111c424`]( /Users/caoqu/team-agent/customer-agent/docs/superpowers/specs/archive-design.md)";

    expect(parseRichInlineTokens(`设计规格已写入并单独提交：${raw}。`)).toEqual([
      { type: "text", value: "设计规格已写入并单独提交：" },
      {
        type: "artifact",
        label: "`111c424`",
        path: "/Users/caoqu/team-agent/customer-agent/docs/superpowers/specs/archive-design.md",
        raw,
      },
      { type: "text", value: "。" },
    ]);
  });

  it("does not parse an artifact-looking value inside inline code", () => {
    expect(parseRichInlineTokens("示例：`[报告](/tmp/report.md)`")).toEqual([
      { type: "text", value: "示例：" },
      { type: "code", value: "[报告](/tmp/report.md)" },
    ]);
  });

  it("parses Codex file citations as local artifacts", () => {
    const path = "/Users/caoqu/Documents/Codex/outputs/自主移动机器人_中英综合版.pptx";
    const raw = `:codex-file-citation{path="${path}" purpose="output"}`;

    expect(parseMarkdownLinks(`交付物：${raw}`)).toEqual([
      { type: "text", value: "交付物：" },
      {
        type: "artifact",
        label: "自主移动机器人_中英综合版.pptx",
        path,
        raw,
      },
    ]);
  });

  it("parses workbook citations with artifact metadata as downloadable artifacts", () => {
    const path = "/Users/caoqu/refund/outputs/risk-detail-20261021/黄牛风控赔付明细_20260701-20261021.xlsx";
    const raw = `:codex-file-citation{path="${path}" artifact_kind="workbook" purpose="output"}`;
    const expected = [{ type: "artifact", label: "黄牛风控赔付明细_20260701-20261021.xlsx", path, raw }];

    expect(parseMarkdownLinks(raw)).toEqual(expected);
    expect(parseRichInlineTokens(raw)).toEqual(expected);
  });

  it("shows the sheet and range of a workbook source citation without changing the file target", () => {
    const path = "/tmp/国内机票 出低价取数.xlsx";
    const raw = `:codex-file-citation{path="${path}" artifact_kind="workbook" purpose="source" sheet="出低价取数" range="A166:I166"}`;
    const expected = [{ type: "artifact", label: "国内机票 出低价取数.xlsx · 出低价取数!A166:I166", path, purpose: "source", raw }];
    expect(parseMarkdownLinks(raw)).toEqual(expected);
    expect(parseRichInlineTokens(raw)).toEqual(expected);
  });

  it.each([
    'artifact_kind="workbook" sheet="汇总"',
    'artifact_kind="workbook" range="C27"',
    'artifact_kind="workbook" sheet=" " range="C27"',
    'artifact_kind="document" sheet="汇总" range="C27"',
    'artifact_kind="workbook" sheet="汇总" range="C27" range="C28"',
  ])("leaves invalid workbook locators as text: %s", attributes => {
    const raw = `:codex-file-citation{path="/tmp/report.xlsx" purpose="source" ${attributes}}`;
    expect(parseRichInlineTokens(raw)).toEqual([{ type: "text", value: raw }]);
  });

  it("rejects unsafe paths and duplicate metadata even with artifact kind", () => {
    for (const raw of [
      ':codex-file-citation{path="outputs/report.xlsx" artifact_kind="workbook" purpose="output"}',
      ':codex-file-citation{path="/tmp/report.xlsx" artifact_kind="workbook" artifact_kind="workbook"}',
    ]) {
      expect(parseMarkdownLinks(raw)).toEqual([{ type: "text", value: raw }]);
    }
  });

  it("keeps unsafe or malformed Codex file citations as plain text", () => {
    const relative = ':codex-file-citation{path="outputs/report.pptx" purpose="output"}';
    const unknownAttribute = ':codex-file-citation{path="/tmp/report.pptx" target="output"}';

    expect(parseMarkdownLinks(relative)).toEqual([{ type: "text", value: relative }]);
    expect(parseMarkdownLinks(unknownAttribute)).toEqual([{ type: "text", value: unknownAttribute }]);
  });

  it("parses Codex visualize markers as local artifacts", () => {
    const raw = '\uE200visualize\uE202{"path":"/tmp/demo.html","mode":"wide","title":"原型图"}\uE201';

    expect(parseRichInlineTokens(`交付物：${raw}`)).toEqual([
      { type: "text", value: "交付物：" },
      {
        type: "artifact",
        label: "原型图",
        path: "/tmp/demo.html",
        raw,
      },
    ]);
  });

  it("uses the visualize artifact basename when its title is missing or blank", () => {
    const missingTitle = '\uE200visualize\uE202{"path":"/tmp/first-demo.html","mode":"wide"}\uE201';
    const blankTitle = '\uE200visualize\uE202{"path":"/tmp/second-demo.html","title":"  "}\uE201';

    expect(parseRichInlineTokens(`${missingTitle} ${blankTitle}`)).toEqual([
      {
        type: "artifact",
        label: "first-demo.html",
        path: "/tmp/first-demo.html",
        raw: missingTitle,
      },
      { type: "text", value: " " },
      {
        type: "artifact",
        label: "second-demo.html",
        path: "/tmp/second-demo.html",
        raw: blankTitle,
      },
    ]);
  });

  it.each([
    '\uE200visualize\uE202{broken}\uE201',
    '\uE200visualize\uE202{"path":"outputs/demo.html","title":"原型图"}\uE201',
    '\uE200visualize\uE202{"path":"/tmp/demo.html?download=1","title":"原型图"}\uE201',
    '\uE200visualize\uE202{"path":"/tmp/demo.html#preview","title":"原型图"}\uE201',
    '\uE200visualize\uE202{"path":"/tmp/demo.html","title":42}\uE201',
    '\uE200visualize\uE202{"path":"/tmp/demo.html","mode":true}\uE201',
  ])("keeps an invalid Codex visualize marker as plain text", (raw) => {
    expect(parseRichInlineTokens(raw)).toEqual([{ type: "text", value: raw }]);
  });

  it("does not parse a Codex visualize marker inside inline code", () => {
    const raw = '\uE200visualize\uE202{"path":"/tmp/demo.html","title":"原型图"}\uE201';
    expect(parseRichInlineTokens(`\`${raw}\``)).toEqual([{ type: "code", value: raw }]);
  });

  it.each([
    ["file:///Users/example/.obsidian/wiki/projects/demo/synthesis/performance.md", "/Users/example/.obsidian/wiki/projects/demo/synthesis/performance.md", undefined],
    ["file://localhost/tmp/%E6%8A%A5%E5%91%8A%20final.md#L3-L7", "/tmp/报告 final.md", 3],
    ["FILE:///C:/Docs/My%20Report.md:12", "C:/Docs/My Report.md", 12],
  ])("opens local file URL %s through the artifact preview", (href, path, line) => {
    const raw = `[查看完整执行计划及实测记录](${href})`;
    const expected = [{ type: "artifact", label: "查看完整执行计划及实测记录", path, raw, ...(line ? { line } : {}) }];
    expect(parseMarkdownLinks(raw)).toEqual(expected);
    expect(parseRichInlineTokens(raw)).toEqual(expected);
  });

  it.each([
    "file://server.example/share/report.md",
    "file:////server/share/report.md",
    "file:///tmp/..//server/share/report.md",
    "file:///tmp/sub%2Freport.md",
    "file:///tmp/sub%5Creport.md",
    "file:///tmp/report%00.md",
    "file:///tmp/report%.md",
    "file:///tmp/report.md?download=1",
    "file:///tmp/report.md#section",
  ])("keeps unsafe or ambiguous file URL %s as plain text", (href) => {
    const raw = `[报告](${href})`;
    const expected = [{ type: "text", value: raw }];
    expect(parseMarkdownLinks(raw)).toEqual(expected);
    expect(parseRichInlineTokens(raw)).toEqual(expected);
  });

  it("keeps relative paths and custom schemes as plain text", () => {
    const relative = "[报告](outputs/report.pdf)";
    const custom = "[报告](custom:///tmp/report.pdf)";
    expect(parseMarkdownLinks(relative)).toEqual([{ type: "text", value: relative }]);
    expect(parseMarkdownLinks(custom)).toEqual([{ type: "text", value: custom }]);
  });
});
