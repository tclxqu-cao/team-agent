import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const shared = readFileSync(new URL("../../styles/global.css", import.meta.url), "utf8");
const web = readFileSync(new URL("../../../../../webapp/src/presentation/web.css", import.meta.url), "utf8");
const navigation = shared.slice(shared.indexOf("/* Shared workspace navigation;"));

describe("shared workspace navigation across phone, tablet and desktop", () => {
  it("starts tab overlays and the collapsed rail at the bottom of the workspace tabs", () => {
    const collaboration = readFileSync(new URL("../collaboration/collaboration.css", import.meta.url), "utf8");
    expect(collaboration).toMatch(/\.collab-desktop-overlay\s*\{[^}]*inset: var\(--workspace-tab-bar-height, 52px\) 0 0;/);
    expect(shared).toMatch(/\.has-workspace-tabs \.sidebar-agent-rail\s*\{[^}]*top: var\(--workspace-tab-bar-height, 52px\);/);
  });

  it("slides the whole selection behind Agent icons in both orientations", () => {
    const css = readFileSync(new URL("../../styles/sidebar-navigation.css", import.meta.url), "utf8");
    const fill = css.match(/\.agent-workspace-track > button\[aria-selected="true"\]::after \{([^}]+)\}/)?.[1];
    expect(fill).toContain("height: auto;");
    expect(fill).toContain("border-radius: inherit;");
    expect(fill).toContain("background: var(--surface-selected");
    expect(css).toMatch(/\.agent-workspace-track > button\[data-tab-slide\]::after \{\s*animation-name: agent-tab-slide;/);
    expect(css).not.toMatch(/\.agent-workspace-switcher[^{}]*::after\s*\{[^}]*height: 2px/);
  });

  it("shares Agent rail and sidebar styles with a pointer-specific row density", () => {
    expect(navigation.match(/@media[^\n{]+/g)).toEqual(["@media (hover: hover) and (pointer: fine) "]);
    expect(navigation).not.toContain("data-web-shell");
    for (const selector of [".agent-workspace-track", ".sidebar-search-field", ".sidebar-project-toolbar", ".sidebar-row-action"]) {
      expect(navigation).toContain(selector);
      expect(web).not.toContain(`body[data-web-shell="1"] .app-sidebar ${selector}`);
    }
    expect(navigation).toContain("grid-auto-columns: calc((100% - 16px) / 5)");
    expect(navigation).toContain("min-inline-size: 0");
    expect(navigation).toContain("min-height: 44px");
  });

  it("reserves window chrome space only in the native desktop shell", () => {
    const app = readFileSync(new URL("../../App.tsx", import.meta.url), "utf8");
    expect(app).toContain('paddingTop: hasDesktopWorkspaceTabs ? 0 : !webShell ? 56 : browserWorkspace ? 8 : 12');
    expect(app).toContain('{!webShell && !hasDesktopWorkspaceTabs && <div className="sidebar-window-drag-region"');
  });

  it("keeps drawer sizing and desktop window chrome out of shared navigation", () => {
    expect(web).toContain("width: min(88vw, 348px)");
    expect(navigation).not.toContain("88vw");
    expect(navigation).not.toContain(".sidebar-window-drag-region");
    expect(navigation).toContain(".agent-workspace-switcher:not(.is-vertical)");
  });
});
