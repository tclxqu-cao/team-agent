import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SettingsNavigation, type SettingsTab } from "./SettingsDialog";

function navigation(tab: SettingsTab, expanded = false, mobile = true) {
  const html = renderToStaticMarkup(createElement(SettingsNavigation, {
    tab, expanded, mobile, toggleRef: createRef<HTMLButtonElement>(),
    onToggle: () => {}, onSelect: () => {},
  }));
  const buttons = Array.from(html.matchAll(/<button([^>]*)>(.*?)<\/button>/g), ([, attrs, body]) => ({
    label: body.replace(/<[^>]+>/g, ""),
    current: attrs.includes('aria-current="page"'),
  }));
  return {
    html,
    labels: buttons.map(b => b.label),
    selected: buttons.filter(b => b.current).map(b => b.label),
  };
}

describe("settings navigation", () => {
  it("includes model and manual sync sections", () => {
    const desktop = navigation("memory", false, false);
    expect(desktop.labels).toEqual(["通用", "模型", "MCP", "记忆", "技能", "智能体", "LSP", "同步记录"]);
    expect(desktop.selected).toEqual(["记忆"]);
    expect(desktop.html).not.toContain("aria-expanded");
  });

  it("has three direct actions and a disclosure on mobile", () => {
    const closed = navigation("skill");
    expect(closed.labels).toEqual(["通用", "技能", "智能体", "更多"]);
    expect(closed.selected).toEqual(["技能"]);
    expect(closed.html).toContain('aria-expanded="false"');
    const open = navigation("skill", true);
    expect(open.labels).toEqual(["通用", "技能", "智能体", "收起", "模型", "MCP", "记忆", "LSP", "同步记录"]);
    expect(open.selected).toEqual(["技能"]);
    expect(open.html).toContain('aria-expanded="true"');
    const controls = open.html.match(/aria-controls="([^"]+)"/)?.[1];
    expect(open.html).toContain(`id="${controls}"`);
  });

  it.each([["mcp", "MCP"], ["memory", "记忆"], ["lsp", "LSP"]] as const)(
    "identifies %s in the fourth slot until expanded", (tab, label) => {
      const closed = navigation(tab);
      expect(closed.labels).toEqual(["通用", "技能", "智能体", label]);
      expect(closed.selected).toEqual([label]);
      expect(closed.html).toContain(`aria-label="${label}，展开更多分类"`);
      expect(navigation(tab, true).selected).toEqual([label]);
    },
  );
});
