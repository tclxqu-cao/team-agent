import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const page = readFileSync(new URL("./WebConsole.tsx", import.meta.url), "utf8");
const toolbar = readFileSync(new URL("../../../shared/src/console/ResponsiveToolbar.tsx", import.meta.url), "utf8");
const header = readFileSync(new URL("../../../desktop/renderer/components/DesktopHeaderActions.tsx", import.meta.url), "utf8");

describe("wide web workspace header alignment", () => {
  it("hides the browser account avatar but keeps its dialogs mounted", () => {
    expect(page).toContain("hideAvatar={inlineWorkspace && agentsTabActive}");
    expect(page).toContain("<div hidden>{computerSwitcher}</div>");
    expect(toolbar).toContain('<div className="toolbar-avatar" hidden={hideAvatar}');
  });

  it("uses one desktop header for pinned tools and the customize menu", () => {
    expect(page).not.toContain("pinDesktopItems");
    expect(page).toContain("headerActions: WorkspaceHeaderAction[]");
    expect(page).not.toContain('aria-label="自定义顶栏"');
    expect(header).toContain('aria-expanded={editing} onClick={() => setEditing(value => !value)}');
    expect(header).toContain('"自定义顶栏"');
    expect(header).toContain("togglePinned(id)");
  });

  it("keeps remote desktop in the more menu by default", () => {
    expect(page).toContain('desktopTool("desktop-live", "remote", "远程桌面", "apps")');
    expect(page).not.toMatch(/desktopTool\("desktop-live"[^}]*pinned/);
  });

  it("shows the session computer only while it is driving a computer", () => {
    const chatView = readFileSync(new URL("../../../desktop/renderer/components/ChatView.tsx", import.meta.url), "utf8");
    expect(chatView).toContain("sessionDesktop.available && (!desktopHeader || sessionDesktop.isOperating)");
  });
});
