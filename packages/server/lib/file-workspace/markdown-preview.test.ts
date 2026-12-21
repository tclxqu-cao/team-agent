import { describe, expect, it } from "vitest";
import {
  MAX_MARKDOWN_PREVIEW_BYTES,
  isMarkdownPreviewPath,
  renderMarkdownPreviewDocument,
} from "./markdown-preview.mjs";

describe("Markdown preview document", () => {
  it.each(["README.md", "guide.MARKDOWN", "note.mdown", "note.mkdn", "page.mdx"])(
    "recognizes %s as Markdown",
    (filePath) => expect(isMarkdownPreviewPath(filePath)).toBe(true),
  );

  it("leaves non-Markdown files on their existing preview path", () => {
    expect(isMarkdownPreviewPath("page.html")).toBe(false);
    expect(isMarkdownPreviewPath("data.json")).toBe(false);
  });

  it("renders common GFM content into a responsive standalone document", () => {
    const rendered = renderMarkdownPreviewDocument([
      "# Preview",
      "",
      "- [x] complete",
      "",
      "| Name | Value |",
      "| --- | --- |",
      "| one | two |",
      "",
      "```ts",
      "const ready = true;",
      "```",
      "",
      "![diagram](images/diagram.png)",
    ].join("\n"), { title: "README.md" });

    expect(rendered).toContain("<!doctype html>");
    expect(rendered).toContain("<h1>Preview</h1>");
    expect(rendered).toMatch(/<input(?=[^>]*type="checkbox")(?=[^>]*checked="")(?=[^>]*disabled="")[^>]*>/);
    expect(rendered).toContain("<table>");
    expect(rendered).toContain('<pre><code class="language-ts">');
    expect(rendered).toContain('src="images/diagram.png"');
    expect(rendered).toContain("overflow-x: auto");
    expect(rendered).toContain("@media (max-width: 520px)");
    expect(MAX_MARKDOWN_PREVIEW_BYTES).toBe(8 * 1024 * 1024);
  });

  it("renders inbox-item markers as a safe card instead of exposing the directive", () => {
    const rendered = renderMarkdownPreviewDocument(
      '::inbox-item{title="Wiki raw upgrade completed" summary="323 drafts archived"}',
    );

    expect(rendered).toContain('<aside class="markdown-inbox-item" role="note">');
    expect(rendered).toContain('<strong class="markdown-inbox-item-title">Wiki raw upgrade completed</strong>');
    expect(rendered).toContain('<span class="markdown-inbox-item-summary">323 drafts archived</span>');
    expect(rendered).not.toContain("::inbox-item{");
  });

  it("escapes document titles and embedded raw HTML", () => {
    const rendered = renderMarkdownPreviewDocument(
      '<script>alert(1)</script>\n<div onclick="alert(2)">unsafe</div>',
      { title: '<img src=x onerror="alert(3)">' },
    );

    expect(rendered).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(rendered).toContain("&lt;div onclick=&quot;alert(2)&quot;&gt;unsafe&lt;/div&gt;");
    expect(rendered).toContain("<title>&lt;img src=x onerror=&quot;alert(3)&quot;&gt;</title>");
    expect(rendered).not.toContain("<script>");
    expect(rendered).not.toContain("<div onclick=");
  });

  it("ignores theme values that are not plain colors", () => {
    const theme = new URLSearchParams({
      "md-bg": "#ffffff; color: red",
      "md-text": "#111827",
      "md-accent": "#4f6ef7",
      "md-scheme": "light",
    });
    const rendered = renderMarkdownPreviewDocument("# Example", { theme });

    expect(rendered).not.toContain("--md-preview-bg:");
    expect(rendered).not.toContain("color: red");
  });
});
