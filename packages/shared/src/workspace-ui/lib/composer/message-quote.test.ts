import { describe, expect, it } from "vitest";
import { appendMessageQuote, readQuoteImages, wholeMessageQuote } from "./message-quote";

describe("message quotes", () => {
  it("preserves the draft and leaves the cursor on a fresh line outside the quote", () => {
    expect(appendMessageQuote("", "第一段\r\n\r\n  line 2\n")).toBe("> 第一段\n>\n>   line 2\n\n");
    for (const draft of ["/skill 说明", "/skill 说明\n", "/skill 说明\n\n"]) {
      const first = appendMessageQuote(draft, "一");
      expect(appendMessageQuote(first, "二")).toBe("/skill 说明\n\n> 一\n\n> 二\n\n");
      expect(appendMessageQuote(draft, " \t\n")).toBe(draft);
    }
  });

  it("quotes the visible response without private memory citations", () => {
    const body = "回答\n<oai-mem-citation>\nmetadata\n</oai-mem-citation>";
    expect(wholeMessageQuote({ role: "assistant" }, body).text).toBe("回答");
    expect(wholeMessageQuote({ role: "user" }, body).text).toBe(body);
  });

  it("keeps file names and attaches an inline image only once when history also lists it", async () => {
    const png = "data:image/png;base64,AAAA";
    const quote = wholeMessageQuote({
      role: "user", images: [png], fileAttachmentNames: ["说明.txt"],
      presentation: { attachments: [{ type: "image", name: "图片", dataUrl: png }] },
    }, "这张图");
    expect(quote.text).toBe("这张图\n[文件：说明.txt]\n[图片]");
    expect(await readQuoteImages(quote.images, async () => "")).toEqual({ available: [png], missing: 0 });
  });

  it("keeps accessible originals when other history attachments fail or are unavailable", async () => {
    const quote = wholeMessageQuote({ role: "assistant", presentation: { attachments: [
      { type: "image", name: "one", imageId: "ok" },
      { type: "image", name: "two", imageId: "expired" },
      { type: "image", name: "three", unavailable: true },
      { type: "image", name: "four", dataUrl: "https://example.org/image" },
    ] } }, "");
    expect(quote.text).toBe("[4 张图片]");
    const original = "data:image/jpeg;base64,AAAA";
    expect(await readQuoteImages(quote.images, async id => {
      if (id !== "ok") throw new Error("unavailable");
      return original;
    })).toEqual({ available: [original], missing: 3 });
  });
});
