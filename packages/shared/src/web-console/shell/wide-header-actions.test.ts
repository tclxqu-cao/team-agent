import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const page = readFileSync(new URL("./WebConsole.tsx", import.meta.url), "utf8");
const header = readFileSync(new URL("../../workspace-ui/components/workspaces/DesktopHeaderActions.tsx", import.meta.url), "utf8");
const headerStore = readFileSync(new URL("../../workspace-ui/stores/desktopHeaderStore.ts", import.meta.url), "utf8");

describe("wide web workspace header alignment", () => {
  it("hides the browser account avatar but keeps its dialogs mounted", () => {
    expect(page).toContain("<div hidden>{computerSwitcher}</div>");
  });

  it("uses one desktop header for pinned tools and the customize menu", () => {
    expect(page).not.toContain("pinDesktopItems");
    expect(page).toContain("headerActions: WorkspaceHeaderAction[]");
    expect(page).not.toContain('aria-label="自定义顶栏"');
    expect(header).toContain('aria-expanded={editing} onClick={() => setEditing(value => !value)}');
    expect(header).toContain('"自定义顶栏"');
    expect(header).toContain("togglePinned(id)");
  });

  it("pins remote desktop by default", () => {
    expect(page).toContain('desktopTool("desktop-live", "remote", "远程桌面", "apps")');
    expect(headerStore).toContain('const DEFAULT_PINNED: WorkspaceHeaderActionId[] = ["changes", "files", "desktop-live", "settings"]');
  });

  it("keeps the session computer action available in every header layout", () => {
    const chatView = readFileSync(new URL("../../workspace-ui/components/chat/ChatView.tsx", import.meta.url), "utf8");
    expect(chatView).toContain("const sessionDesktopAction = sessionDesktop.available && <button");
    expect(chatView).toContain('aria-label="查看会话桌面"');
    expect(chatView).not.toContain("sessionDesktop.available && (!desktopHeader || sessionDesktop.isOperating)");
  });
});
