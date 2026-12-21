import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const chatView = readFileSync(new URL("./ChatView.tsx", import.meta.url), "utf8");

describe("ChatView session desktop action", () => {
  it("keeps the remote desktop action available on every session header layout", () => {
    expect(chatView).toContain("const sessionDesktopAction = sessionDesktop.available && <button");
    expect(chatView).toContain('aria-label="查看会话桌面"');
    expect(chatView).toContain("onClick={sessionDesktop.open}");
    expect(chatView).not.toContain("sessionDesktop.available && (!desktopHeader || sessionDesktop.isOperating)");
  });
});
