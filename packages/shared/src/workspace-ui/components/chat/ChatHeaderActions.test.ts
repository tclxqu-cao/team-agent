import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ChatHeaderActions from "./ChatHeaderActions";
import { isWebShell } from "../../web/webLayout";

vi.mock("../../stores/uiStore", () => ({
  useUIStore: (selector: (state: { navigationLayout: string }) => unknown) => selector({ navigationLayout: "classic" }),
}));
vi.mock("../../web/webLayout", () => ({
  isWebShell: vi.fn(),
  hasDesktopWorkspaceLayout: () => !vi.mocked(isWebShell)(),
  useNarrowViewport: () => false,
}));

const baseProps = {
  appearanceOpen: false,
  settingsOpen: false,
  onToggleAppearance: () => {},
  onOpenSettings: () => {},
};

describe("ChatHeaderActions", () => {
  it("excludes the share trigger and dialog together from Electron window dragging", () => {
    const view = readFileSync(new URL("./ChatView.tsx", import.meta.url), "utf8");
    const css = readFileSync(new URL("../../styles/desktop-chat-header.css", import.meta.url), "utf8");
    expect(view).toMatch(/const headerActions = <>[\s\S]*?<ShareConversation/);
    expect(view).toMatch(/className="chat-title-actions">[\s\S]*?\{headerActions\}/);
    expect(css).toMatch(/\.chat-title-actions\s*\{[^}]*-webkit-app-region:\s*no-drag/);
  });

  beforeEach(() => {
    vi.mocked(isWebShell).mockReturnValue(false);
  });

  it("keeps global settings in the standalone Web header menu", () => {
    vi.mocked(isWebShell).mockReturnValue(true);
    const topLevelWindow = { get parent() { return this; } };
    vi.stubGlobal("window", topLevelWindow);
    try {
      const html = renderToStaticMarkup(createElement(ChatHeaderActions, baseProps));
      expect(html).toContain('aria-label="更多功能"');
      expect(html).not.toContain('aria-label="隐藏后台"');
      expect(html).not.toContain('aria-label="皮肤"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never renders the browser live action (it lives in the web shell tab bar)", () => {
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, baseProps));

    expect(html).not.toContain('aria-label="打开浏览器直播"');
    expect(html).not.toContain("chat-header-action--browser-live");
  });

  it("does not render an AI Hub menu action", () => {
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, baseProps));
    expect(html).not.toContain('aria-label="打开 AI Hub"');
    expect(html).not.toContain("chat-header-action--ai-hub");
    expect(html).not.toContain("AI Hub");
  });

  it("does not render the Flow Studio action in the conversation title bar", () => {
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, {
      ...baseProps,
      onOpenFileManager: () => {},
    }));

    expect(html).not.toContain('aria-label="打开 Flow Studio"');
    expect(html).not.toContain("chat-header-action--flow-studio");
  });

  it.each([false, true])("uses the folder icon for the file manager when available (web: %s)", web => {
    vi.mocked(isWebShell).mockReturnValue(web);
    const hidden = renderToStaticMarkup(createElement(ChatHeaderActions, baseProps));
    const visible = renderToStaticMarkup(createElement(ChatHeaderActions, {
      ...baseProps,
      filesOpen: true,
      onOpenFileManager: () => {},
    }));

    expect(hidden).not.toContain('aria-label="打开文件管理"');
    expect(visible).toMatch(/aria-label="打开文件管理" aria-expanded="true"[^>]*><svg[^>]*lucide-folder-open/);
    expect(visible).toContain("chat-header-action--files is-active");
  });

  it("does not render AI Hub in the web header", () => {
    vi.mocked(isWebShell).mockReturnValue(true);
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, baseProps));
    expect(html).not.toContain("打开 AI Hub");
    expect(html).not.toContain("AI Hub");
  });

  it.each([false, true])("keeps the supplied conversation action in the title header (web: %s)", web => {
    vi.mocked(isWebShell).mockReturnValue(web);
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, {
      ...baseProps,
      headerAccessory: createElement("button", { "aria-label": "新建" }),
    }));
    expect(html).toContain('aria-label="新建"');
    expect(html).not.toContain('aria-label="打开文件管理"');
  });
});
