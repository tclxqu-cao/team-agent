import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const page = readFileSync(new URL("./WebConsole.tsx", import.meta.url), "utf8");
const header = readFileSync(new URL("../../workspace-ui/components/workspaces/DesktopHeaderActions.tsx", import.meta.url), "utf8");
const computers = readFileSync(new URL("../computers/ComputerSwitcher.tsx", import.meta.url), "utf8");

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

  it("opens remote desktop from each computer instead of the workspace header", () => {
    expect(page).not.toContain('id: "desktop-live",');
    expect(computers).toContain('openCloudComputer(device, "remote-desktop")');
    expect(computers).toContain('openLocalComputer(computer, "remote-desktop")');
  });

  it("keeps the separate session desktop action in the conversation header", () => {
    const chatView = readFileSync(new URL("../../workspace-ui/components/chat/ChatView.tsx", import.meta.url), "utf8");
    expect(chatView).toMatch(/const sessionDesktopAction = sessionDesktop\.available && [^;\n]*<button/);
    expect(chatView).toContain('aria-label="查看会话桌面"');
    expect(chatView).not.toContain("sessionDesktop.available && (!desktopHeader || sessionDesktop.isOperating)");
  });
});
