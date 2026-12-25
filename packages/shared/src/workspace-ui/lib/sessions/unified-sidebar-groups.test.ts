import { describe, expect, it } from "vitest";
import { groupItemsByDate, moveSectionOrder, orderContentFilterSections, planContentFilterSections, sectionDragShift, sectionDropTarget } from "./unified-sidebar-groups";

describe("planContentFilterSections", () => {
  it("plans Bot / 群聊 / 会话 sections for 全部 with a create action on each", () => {
    const sections = planContentFilterSections({ filter: "all", botCount: 3, groupCount: 2, sessionCount: 8 });
    expect(sections.map(s => [s.kind, s.count, s.createLabel])).toEqual([
      ["session", 8, "新增会话"],
      ["bot", 3, "新增 Bot"],
      ["group", 2, "新增群聊"],
    ]);
  });

  it("keeps empty sections in 全部 view so their add actions stay available", () => {
    const sections = planContentFilterSections({ filter: "all", botCount: 0, groupCount: 0, sessionCount: 4 });
    expect(sections.map(section => [section.kind, section.count, section.createLabel])).toEqual([
      ["session", 4, "新增会话"],
      ["bot", 0, "新增 Bot"],
      ["group", 0, "新增群聊"],
    ]);
    expect(planContentFilterSections({ filter: "all", botCount: 0, groupCount: 0, sessionCount: 0 }).map(section => section.kind))
      .toEqual(["session", "bot", "group"]);
  });

  it("reorders sections by a dragged order and moves one kind onto another", () => {
    const planned = planContentFilterSections({ filter: "all", botCount: 1, groupCount: 1, sessionCount: 1 });
    expect(orderContentFilterSections(planned, ["group", "session", "bot"]).map(section => section.kind))
      .toEqual(["group", "session", "bot"]);
    expect(moveSectionOrder(["session", "bot", "group"], "group", "session")).toEqual(["group", "session", "bot"]);
    expect(moveSectionOrder(["session", "bot", "group"], "session", "session")).toEqual(["session", "bot", "group"]);
    const rows = [{ id: "session", top: 0, bottom: 40 }, { id: "bot", top: 40, bottom: 80 }];
    expect(sectionDropTarget(rows, 10)).toBe("session");
    expect(sectionDropTarget(rows, 90)).toBe("bot");
    expect(sectionDropTarget(rows, 200)).toBeUndefined();
    const stacked = [
      { id: "session", top: 0, bottom: 40 },
      { id: "bot", top: 40, bottom: 90 },
      { id: "group", top: 90, bottom: 130 },
    ];
    expect(sectionDragShift(stacked, "session", "bot")).toEqual({ session: 50, bot: -40 });
    expect(sectionDragShift(stacked, "group", "session")).toEqual({ session: 40, bot: 40, group: -90 });
    expect(sectionDragShift(stacked, "bot", "bot")).toEqual({});
  });

  it("keeps only the selected section for single-type filters", () => {
    for (const filter of ["bot", "group", "session"] as const) {
      const sections = planContentFilterSections({ filter, botCount: 2, groupCount: 1, sessionCount: 9 });
      expect(sections).toHaveLength(1);
      expect(sections[0].kind).toBe(filter);
    }
  });
});

describe("groupItemsByDate", () => {
  const now = new Date(2026, 11, 25, 12, 0, 0);
  it("splits items into 今天 / 昨天 / 更早 and keeps undated items in an unlabelled top bucket", () => {
    const items = [
      { id: "a", updated: "2026-12-25T01:00:00" },
      { id: "b", updated: "2026-12-24T23:30:00" },
      { id: "c", updated: "2026-11-02T09:00:00" },
      { id: "d", updated: undefined },
    ];
    const buckets = groupItemsByDate(items, item => item.updated, now);
    expect(buckets.map(b => [b.key, b.label, b.items.map(i => i.id)])).toEqual([
      ["undated", "", ["d"]],
      ["today", "今天", ["a"]],
      ["yesterday", "昨天", ["b"]],
      ["earlier", "更早", ["c"]],
    ]);
  });

  it("respects local midnight boundaries and ignores invalid dates", () => {
    const buckets = groupItemsByDate([
      { id: "late", updated: "2026-12-24T23:59:59" },
      { id: "bad", updated: "not-a-date" },
    ], item => item.updated, now);
    expect(buckets.map(b => [b.key, b.items[0].id])).toEqual([["undated", "bad"], ["yesterday", "late"]]);
    expect(groupItemsByDate([], () => undefined, now)).toEqual([]);
  });
});
