import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import ResponsiveToolbar, { compactToolbarGroups, glassMobileToolbarActions } from "../../console/ResponsiveToolbar";
import { CONSOLE_CSS } from "../../console/console-styles";

describe("shared glass toolbar", () => {
  it("shows files in the mobile menu with the existing appearance cards", () => {
    const grouped = createElement("div", {}, "classic appearance controls");
    const actions = glassMobileToolbarActions([
      { id: "refresh", content: "refresh" },
      { id: "theme", content: grouped, compactItems: [
        { id: "theme", content: "skin" }, { id: "navigation-layout", content: "layout" },
      ] },
      { id: "files", content: "files" },
    ]);
    expect(actions.map(action => action.id)).toEqual(["refresh", "theme", "navigation-layout", "files"]);
    expect(actions.map(action => action.content)).toEqual(["refresh", "skin", "layout", "files"]);
    expect(glassMobileToolbarActions([])).toEqual([]);
    expect(glassMobileToolbarActions([{ id: "theme", content: grouped, compactItems: [] }])).toEqual([]);
  });

  it("splits skin and layout into adjacent independent cells without changing classic items", () => {
    const grouped = createElement("div", {}, "classic appearance controls");
    const items = [
      { id: "remote", content: "remote" },
      { id: "theme", content: grouped, compactItems: [
        { id: "theme", content: "skin" }, { id: "navigation-layout", content: "layout" },
      ] },
      { id: "files", content: "files" },
    ];
    const groups = compactToolbarGroups(items);
    expect(groups.map(group => group.map(item => item.id))).toEqual([["remote"], ["theme", "navigation-layout"], ["files"]]);
    expect(groups[1][0].content).toBe("skin");
    expect(groups[1][1].content).toBe("layout");
    expect(items[1].content).toBe(grouped);
    expect(compactToolbarGroups(items.filter(item => item.id !== "theme")).map(group => group.map(item => item.id))).toEqual([["remote"], ["files"]]);
    expect(compactToolbarGroups([{ id: "empty", content: null, compactItems: [] }])).toEqual([]);
  });

  it("keeps files and updates out of the desktop toolbar while keeping More available", () => {
    const html = renderToStaticMarkup(createElement(ResponsiveToolbar, {
      avatar: createElement("button", { "aria-label": "电脑" }),
      overflowActions: [{ id: "update", content: createElement("button", { "aria-label": "检查更新" }) }],
      items: [
        { id: "files", content: createElement("button", { "aria-label": "我的文件" }) },
        { id: "theme", content: "skin" },
      ],
    }));
    expect(html).toContain("glass-desktop-toolbar");
    expect(html).toContain('aria-label="更多功能"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-label="电脑"');
    expect(html).not.toContain('aria-label="我的文件"');
    expect(html).not.toContain('aria-label="检查更新"');
    expect(html).not.toContain('compact-toolbar');
  });

  it("does not render an empty overflow when all tools are hidden", () => {
    const html = renderToStaticMarkup(createElement(ResponsiveToolbar, { avatar: "", items: [] }));
    expect(html).not.toContain('aria-label="更多功能"');
  });

  it("renders configured tools in the shared workspace's desktop header", () => {
    const html = renderToStaticMarkup(createElement(ResponsiveToolbar, {
      avatar: "",
      pinDesktopItems: true,
      items: [{ id: "files", content: createElement("button", { "aria-label": "我的文件" }) }],
      overflowActions: [{ id: "dashboard", content: "Dashboard" }],
    }));
    expect(html).toContain('class="workspace-toolbar-pins"');
    expect(html).toContain('aria-label="我的文件"');
    expect(html).toContain('aria-label="更多功能"');
  });

  it("keeps tool dialogs mounted when their menu is closed", () => {
    const toolbar = readFileSync(new URL("../../console/ResponsiveToolbar.tsx", import.meta.url), "utf8");
    expect(toolbar).toContain('hidden={!popup.mounted} className="glass-desktop-menu"');
    expect(toolbar).toContain('hidden={!popup.mounted} className="glass-tools-backdrop"');
    expect(toolbar).not.toContain("overflowOpen && portalNode");
    expect(CONSOLE_CSS).toContain('.glass-desktop-menu[hidden], .glass-tools-backdrop[hidden] { display:none; }');
  });

  it("retains configured tool visibility while removing theme-specific layout branches", () => {
    const page = readFileSync(new URL("./WebConsole.tsx", import.meta.url), "utf8");
    expect(page).not.toContain('compact={navigationLayout');
    expect(page).not.toContain('glass={themeId');
    expect(page).toContain('computerConfiguration.settings.visibleTools.flatMap(id => toolbarTools.find(item => item.id === id) ?? [])');
    expect(page).toContain('items={pinnedTools}');
    expect(page).toContain('mobileMenuItems={inlineWorkspace ? [] : toolbarTools}');
    expect(page).not.toContain('{ id: "bots", label: "我的 Bot"');
    expect(page).not.toContain('{ id: "collaboration", content:');
  });
});
