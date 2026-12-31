import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const chatView = readFileSync(new URL("./ChatView.tsx", import.meta.url), "utf8");

describe("ChatView session desktop action", () => {
  it("shows the desktop action in the toolbar or the active session header", () => {
    expect(chatView).toContain("const sessionDesktopAction = sessionDesktop.available && (!actionsInSessionHeader || desktopInUse) && <button");
    expect(chatView).toContain('aria-label="查看会话桌面"');
    expect(chatView).toContain("onClick={sessionDesktop.open}");
    expect(chatView).toContain("const desktopInUse = Boolean(sessionDesktop.runId || sessionDesktop.showPreview)");
    expect(chatView).toContain("control: !actionsInSessionHeader && sessionDesktopAction");
    expect(chatView).toContain('aria-label="当前会话操作">{sessionDesktopAction}{changesAction}');
  });
});
