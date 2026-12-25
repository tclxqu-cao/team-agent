import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SettingsNavigation, type SettingsTab } from "./SettingsDialog";

function navigation(tab: SettingsTab, mobile = true) {
  const html = renderToStaticMarkup(createElement(SettingsNavigation, {
    tab, mobile,
    onSelect: () => {},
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
    const desktop = navigation("memory", false);
    expect(desktop.labels).toEqual(["通用", "模型", "MCP", "记忆", "技能", "智能体", "Bot", "LSP", "同步记录"]);
    expect(desktop.selected).toEqual(["记忆"]);
    expect(desktop.html).not.toContain("aria-expanded");
  });

  it("lists every other section as a single tap from the phone settings page", () => {
    const index = navigation("settings");
    expect(index.labels).toEqual(["模型", "MCP", "记忆", "技能", "智能体", "Bot", "LSP", "同步记录"]);
    expect(index.html).not.toContain("aria-expanded");
    expect(index.html).toContain("settings-group");
  });
});
