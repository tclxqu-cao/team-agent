import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import CompactionBanner from "./CompactionBanner";

const entries = [1, 2, 3].map(ordinal => ({
  ordinal, messageId: String(ordinal), pageToken: "page." + ordinal, preview: "原始问题" + ordinal,
}));

describe("CompactionBanner", () => {
  it("links referenced questions and renders the summary as plain text", () => {
    const html = renderToStaticMarkup(<CompactionBanner summary="进度 <b>待验证</b>"
      entries={entries} sourceOrdinals={[1, 3]} onSelect={() => {}} />);
    expect(html).toContain("<details");
    expect(html).toContain("&lt;b&gt;");
    expect(html).toContain("原始问题1");
    expect(html).not.toContain("原始问题2");
    expect(html).toContain("原始问题3");
  });
  it("hides malformed legacy summaries and links the first question", () => {
    const html = renderToStaticMarkup(<CompactionBanner summary="<dots_function_call>"
      entries={entries} onSelect={() => {}} />);
    expect(html).toContain("摘要不可用");
    expect(html).not.toContain("dots_function_call");
    expect(html).toContain("原始问题1");
  });
  it("keeps the marker for other engines compact", () => {
    expect(renderToStaticMarkup(<CompactionBanner />)).not.toContain("<details");
  });
});
