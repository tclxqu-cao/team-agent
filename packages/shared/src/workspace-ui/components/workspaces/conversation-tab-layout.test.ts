import { describe, expect, it } from "vitest";
import { closeConversationTab, selectConversationTab, splitConversationTabs, type ConversationTabLayout } from "./conversation-tab-layout";

const single: ConversationTabLayout = { activeId: null, companion: null };

describe("conversation split tabs", () => {
  it("places the dragged tab on the requested side and keeps the current conversation", () => {
    expect(splitConversationTabs(single, "terminal", "right")).toEqual({
      activeId: "terminal", companion: { id: null, side: "left" },
    });
    expect(splitConversationTabs(single, "chat", "left")).toEqual({
      activeId: "chat", companion: { id: null, side: "right" },
    });
    expect(splitConversationTabs(single, null, "left")).toBe(single);
    expect(splitConversationTabs({ activeId: "chat", companion: null }, "chat", "right", null)).toEqual({
      activeId: "chat", companion: { id: null, side: "left" },
    });
  });

  it("changes focus without moving the panes and replaces only the focused pane when switching tabs", () => {
    const split = splitConversationTabs(single, "chat", "right");
    const focused = selectConversationTab(split, null);
    expect(focused).toEqual({ activeId: null, companion: { id: "chat", side: "right" } });
    expect(selectConversationTab(focused, "terminal")).toEqual({
      activeId: "terminal", companion: { id: "chat", side: "right" },
    });
  });

  it("keeps the opposite pane when dropping a third tab and swaps a visible tab across the divider", () => {
    const split = splitConversationTabs(single, "chat", "right");
    expect(splitConversationTabs(split, "terminal", "right")).toEqual({
      activeId: "terminal", companion: { id: null, side: "left" },
    });
    expect(splitConversationTabs(split, "terminal", "left")).toEqual({
      activeId: "terminal", companion: { id: "chat", side: "right" },
    });
    expect(splitConversationTabs(split, "chat", "left")).toEqual({
      activeId: "chat", companion: { id: null, side: "right" },
    });
  });

  it("closes the split around the remaining tab, including the main conversation", () => {
    const split = splitConversationTabs(single, "chat", "right");
    expect(closeConversationTab(split, "chat")).toEqual(single);
    const focused = selectConversationTab(split, null);
    expect(closeConversationTab(focused, "chat")).toEqual(single);
    const chats = splitConversationTabs({ activeId: "first", companion: null }, "second", "right");
    expect(closeConversationTab(chats, "second")).toEqual({ activeId: "first", companion: null });
  });
});
