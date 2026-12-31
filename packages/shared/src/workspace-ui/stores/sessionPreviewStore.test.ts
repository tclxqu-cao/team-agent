import { afterEach, describe, expect, it } from "vitest";
import { showBotMainPreview, confirmSentPreviews, reviseSentPreview, showSentPreview, useSessionPreviews } from "./sessionPreviewStore";

const preview = (id: string) => useSessionPreviews.getState().get(id)?.text;
afterEach(() => useSessionPreviews.setState(new Map(), true));

describe("local session previews", () => {
  it("shows each send synchronously until the catalog catches up with that session", () => {
    showSentPreview("one", "第一条", "a");
    expect(preview("one")).toBe("第一条");
    showSentPreview("one", "  再核对\n  退款进度  ", "b");
    showSentPreview("two", "另一个会话", "c");
    expect(preview("one")).toBe("再核对 退款进度");
    confirmSentPreviews([{ id: "one" }, { id: "two", lastUserMessage: "另一个会话" }]);
    confirmSentPreviews([{ id: "one", lastUserMessage: "第一条" }]);
    expect(preview("one")).toBe("再核对 退款进度");
    expect(preview("two")).toBeUndefined();
    confirmSentPreviews([{ id: "one", lastUserMessage: "再核对 退款进度" }]);
    expect(useSessionPreviews.getState().size).toBe(0);
  });

  it("ignores an older send failure and applies edits and cancellation only to the latest input", () => {
    showSentPreview("one", "原始消息", "first");
    showSentPreview("one", "排队消息", "queued");
    reviseSentPreview("one", "first");
    expect(preview("one")).toBe("排队消息");
    reviseSentPreview("one", "queued", "修改后");
    expect(preview("one")).toBe("修改后");
    reviseSentPreview("one", "queued");
    expect(preview("one")).toBeUndefined();
  });

  it("uses the Bot main session only and releases its temporary preview on confirmation", () => {
    const main = "personal-agent:bot";
    showBotMainPreview(main, "personal-agent:other", "private");
    expect(useSessionPreviews.getState().size).toBe(0);
    showBotMainPreview(main, main, "  已发出\n消息", "latest");
    expect(preview(main)).toBe("已发出 消息");
    confirmSentPreviews([{ id: main, lastUserMessage: "旧消息" }]);
    expect(preview(main)).toBe("已发出 消息");
    confirmSentPreviews([{ id: main, lastUserMessage: "已发出 消息" }]);
    expect(preview(main)).toBeUndefined();
  });

  it("keeps only bounded, displayable inputs in memory", () => {
    showSentPreview("personal-agent:private", "不应显示");
    showSentPreview("empty", "  ");
    showSentPreview("one", "🙂".repeat(130));
    expect(useSessionPreviews.getState().size).toBe(1);
    expect(preview("one")).toBe("🙂".repeat(119) + "…");
    expect(useSessionPreviews.getInitialState().size).toBe(0);
  });
});
