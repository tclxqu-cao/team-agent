import { describe, expect, it } from "vitest";
import { createMarkdownInboxItemExtension, parseInboxItemMarker } from "./markdown-inbox-item.js";

describe("Markdown inbox item marker", () => {
  it("reads title and summary attributes from a standalone marker", () => {
    expect(parseInboxItemMarker('::inbox-item{title="已完成" summary="共 323 篇"}\n')).toEqual({
      raw: '::inbox-item{title="已完成" summary="共 323 篇"}\n',
      title: "已完成",
      summary: "共 323 篇",
    });
  });

  it("supports escaped quotes and does not consume malformed markers", () => {
    expect(parseInboxItemMarker('::inbox-item{summary="他说 \\"完成\\""}\n')?.summary).toBe('他说 "完成"');
    expect(parseInboxItemMarker('::inbox-item{kind="notice"}\n')).toBeNull();
    expect(parseInboxItemMarker('```text\n::inbox-item{title="示例"}\n```')).toBeNull();
  });

  it("creates a block extension that renders the parsed token", () => {
    const extension = createMarkdownInboxItemExtension((token) => `${token.title}|${token.summary}`);
    expect(extension.level).toBe("block");
    expect(extension.tokenizer('::inbox-item{title="T" summary="S"}\n')).toMatchObject({
      type: "inbox-item",
      title: "T",
      summary: "S",
    });
  });
});
