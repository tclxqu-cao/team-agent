import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sortable = readFileSync(new URL("../../console/SortableToolbarAction.tsx", import.meta.url), "utf8");
const toolbar = readFileSync(new URL("../../console/ResponsiveToolbar.tsx", import.meta.url), "utf8");
const page = readFileSync(new URL("./WebConsole.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../../console/neural-boot.css", import.meta.url), "utf8");
const themePicker = readFileSync(new URL("./ThemePicker.tsx", import.meta.url), "utf8");

describe("shared glass toolbar layout", () => {
  it("keeps the skin popover in view in both classic and compact mobile sheets", () => {
    expect(themePicker).toContain("toolbarAnchor(buttonRef.current)");
    expect(themePicker).toContain("popoverTop(rect, popoverRef.current?.offsetHeight ?? 0, innerHeight)");
  });
  it("fills mobile tool cells including wrapped theme buttons", () => {
    const mobile = css.split("@media (max-width: 899px)")[1].split("@media (min-width: 900px)")[0];
    expect(mobile).toMatch(/\.glass-tool-cell \{[^}]*align-items: stretch;[^}]*padding: 0;/);
    expect(mobile).toContain('.glass-tool-cell > * { width: 100%; min-width: 0; border-radius: inherit; }');
    expect(mobile).toMatch(/\.glass-tool-cell button \{[^}]*width: 100%;[^}]*padding: 0; border-radius: inherit;/);
  });
  it("keeps chat text behind a solid sheet and draws only the original cell border", () => {
    const controls = readFileSync(new URL("../../workspace-ui/styles/controls.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.glass-tools-sheet\s*\{[^}]*background: var\(--ui-tree-bg\);[^}]*box-shadow: none;/);
    expect(css).toMatch(/\.glass-tool-cell\s*\{[^}]*border: 1px solid var\(--ui-glass-border\);[^}]*border-radius: 16px;/);
    expect(css).toMatch(/\.glass-tool-cell button\.file-drawer-toggle\s*\{[^}]*background: transparent;[^}]*border: 0;/);
    expect(controls).not.toMatch(/\.glass-tools-sheet[^{]*\.sortable-toolbar-action button/);
  });
  it("positions the desktop menu using its actual width and observes size changes", () => {
    expect(toolbar).toContain('overflow.current?.offsetWidth');
    expect(toolbar).toContain('if (overflow.current) observer.observe(overflow.current)');
    expect(css).toContain('.glass-desktop-menu { box-sizing: border-box; width: max-content;');
    expect(css).toContain(':is(.glass-desktop-actions, .glass-desktop-menu) button svg { width: 20px; height: 20px; }');
  });
  it("keeps desktop glass tools together at the right and tabs at the left", () => {
    expect(toolbar).toContain("if (!mobile)");
    expect(toolbar).toContain('const primary = pinDesktopItems ? items : items.filter(item => item.id === "remote")');
    expect(toolbar).toContain('const secondary = pinDesktopItems ? [] : items.filter(item => item.id !== "remote")');
    const desktop = css.slice(css.indexOf("@media (min-width: 900px)"));
    expect(desktop).toContain('.terminal-connection { flex: 0 0 auto; min-width: 0; margin-left: auto;');
    expect(desktop).toContain('.glass-desktop-toolbar > .toolbar-avatar { margin-left: 0;');
    expect(desktop).toContain('background: transparent;');
  });
  it("uses compact icon-only actions while retaining names", () => {
    expect(toolbar).not.toContain('<span>{labels[item.id] ?? item.id}</span>');
    expect(toolbar).toContain('label={labels[item.id] ?? item.id}');
    expect(toolbar).not.toContain("LogOut");
    expect(toolbar).not.toContain("chat-header-action--codex-release");
    expect(css).toContain('.glass-tool-cell button svg { width: 20px; height: 20px; }');
  });
  it("uses the glass layout for every skin and navigation preference", () => {
    expect(page).not.toContain('glass={themeId === "glass"}');
    expect(page).not.toContain('compact={navigationLayout');
    expect(toolbar).toContain('window.matchMedia("(max-width: 899px)")');
    expect(toolbar).toContain("if (!mobile)");
    expect(toolbar).not.toContain("if (compact)");
    expect(toolbar).not.toContain("data-toolbar-expanded");
  });
  it("reuses original actions without adding session release", () => {
    expect(toolbar).toContain("{item.content}");
    expect(toolbar).not.toContain("window.confirm(");
    expect(toolbar).not.toContain("createPortal(controls, headerTarget)");
    expect(toolbar).toMatch(/\{controls\}\s*<div className="toolbar-avatar" hidden=\{hideAvatar\}>/);
    expect(toolbar).toContain("<SortableToolbarAction");
  });
  it("omits the computer avatar and its spacing at every width while retaining the dialogs", () => {
    expect(page).toContain("hideTrigger toolbarPanel={computerToolbarPanel}");
    expect(page).toMatch(/<ResponsiveToolbar\b[^>]*\s+hideAvatar\s/);
    expect(page).toContain("avatar={computerSwitcher}");
    expect(css).toMatch(/^\.responsive-toolbar > \.toolbar-avatar\[hidden\] \{ display: none; \}/m);
  });
  it("offers computer management in both the phone overflow and the wide workspace device group", () => {
    const overflow = page.split("overflowActions={[")[1].split("]}")[0];
    expect(overflow).toContain('content: computerManagement.control');
    expect(overflow).not.toContain('id: "bots"');
    expect(overflow).not.toContain('id: "collaboration"');
    expect(page.split("const headerActions: WorkspaceHeaderAction[] = [")[1]).toMatch(/^\s*computerManagement,$/m);
    expect(page).toContain('computerManagementAction(() => setComputerToolbarPanel("manage"))');
  });
  it("places updates in the same sortable overflow as files", () => {
    expect(page).toContain('{ id: "update", label: "检查更新", content: <UpdateCheckButton iconOnly /> }');
    expect(page).toContain('overflowOrderKey={`${workspaceStorageKey}:bot-more-order`}');
    expect(toolbar).toContain('renderOrderedOverflow([...overflowActions, ...mobileActions], "glass-tool-cell")');
    expect(toolbar).not.toContain('items.filter(item => item.id === "files")');
  });
  it("shows selected icons before More while keeping every action in the phone menu", () => {
    expect(toolbar).toContain('const mobileActions = glassMobileToolbarActions(mobileMenuItems ?? items)');
    expect(toolbar).toMatch(/className="glass-mobile-pins"[\s\S]*?items.map\(item => renderItem\([\s\S]*?aria-label="更多功能"/);
  });
  it("starts sorting on movement for touch as well as after a long press", () => {
    const movement = sortable.slice(sortable.indexOf("onPointerMove="), sortable.indexOf("onPointerUp="));
    expect(movement).toContain("Math.hypot(x, y) >= 6");
    expect(movement).not.toContain("event.pointerType");
    expect(sortable).toContain('if (event.pointerType !== "mouse") timer.current = setTimeout');
    expect(toolbar).toContain("拖动排序，也可先长按");
  });
  it("offers the same terminal creation action from More and beside the scrollable titles", () => {
    const titleGroup = page.slice(page.indexOf('className="terminal-tab-group"'), page.indexOf('className="terminal-connection"'));
    expect(titleGroup).toMatch(/<\/div>\s*<button type="button" className="terminal-add"[\s\S]*onClick=\{addTerminal\}><Plus/);
    expect(titleGroup).toContain('className="terminal-tab-list" ref={tabBarRef}');
    expect(page).toMatch(/id: "terminal", label: "终端"[\s\S]*onClick=\{addTerminal\}><SquareTerminal/);
  });
  it("centers tabs and removes legacy active decoration on mobile glass", () => {
    const mobile = css.slice(css.indexOf("@media (max-width: 899px)"));
    expect(mobile).toMatch(/\.terminal-tabs\s*\{[^}]*align-items: center/s);
    expect(mobile).toMatch(/\.terminal-tab-list\s*\{[^}]*height: auto;[^}]*align-items: center/s);
    expect(mobile).toMatch(/\.terminal-tab\.active\s*\{[^}]*box-shadow: none/s);
    expect(mobile).toMatch(/\.terminal-add\s*\{[^}]*margin: 0/s);
  });
  it("applies mobile geometry to all theme palettes", () => {
    const mobile = css.slice(css.indexOf("@media (max-width: 899px)"));
    expect(mobile).toContain('[data-web-theme] .terminal-tabs');
    expect(mobile).toContain('[data-web-theme] .glass-tools-sheet');
  });
  it("moves the phone tab background instead of drawing a second indicator", () => {
    const mobile = css.split("@media (max-width: 899px)")[1].split("@media (min-width: 900px)")[0];
    const motion = mobile.split("@media (prefers-reduced-motion: no-preference)")[1];
    expect(mobile).toMatch(/\.terminal-tab\.active \{[^}]*background: var\(--mobile-tab-fill\)/);
    expect(motion).toContain(".terminal-tab.active[data-tab-slide] { background: transparent; }");
    const pill = motion.split(".terminal-tab.active[data-tab-slide]::after {")[1].split("}")[0];
    expect(pill).toContain("inset: 0;");
    expect(pill).toContain("height: auto;");
    expect(pill).toContain("background: var(--mobile-tab-fill);");
    expect(pill).toContain("animation-name: mobile-tab-slide;");
  });
});
