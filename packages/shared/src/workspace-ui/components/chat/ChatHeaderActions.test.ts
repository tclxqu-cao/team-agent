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
  onHideToBackground: () => {},
  onToggleAppearance: () => {},
  onOpenSettings: () => {},
};

describe("ChatHeaderActions", () => {
  beforeEach(() => {
    vi.mocked(isWebShell).mockReturnValue(false);
  });

  it("keeps the original order of the Web toolbar actions", () => {
    vi.mocked(isWebShell).mockReturnValue(true);
    const topLevelWindow = { get parent() { return this; } };
    vi.stubGlobal("window", topLevelWindow);
    try {
      const html = renderToStaticMarkup(createElement(ChatHeaderActions, baseProps));
      const buttons = [...html.matchAll(/aria-label="(隐藏后台|皮肤|设置)"/g)].map(([, label]) => label);
      expect(buttons).toEqual(["隐藏后台", "皮肤", "设置"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never renders the browser live action (it lives in the web shell tab bar)", () => {
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, baseProps));

    expect(html).not.toContain('aria-label="打开浏览器直播"');
    expect(html).not.toContain("chat-header-action--browser-live");
  });

  it("renders the AI Hub action only when the desktop hub bridge is available", () => {
    const hidden = renderToStaticMarkup(createElement(ChatHeaderActions, baseProps));
    const visible = renderToStaticMarkup(createElement(ChatHeaderActions, {
      ...baseProps,
      onOpenHub: () => {},
    }));

    expect(hidden).not.toContain('aria-label="打开 AI Hub"');
    expect(visible).toContain('aria-label="打开 AI Hub"');
    expect(visible).toContain("chat-header-action--ai-hub");
    expect(visible).not.toContain(">AI Hub · 多模型网页对比<");
    expect(visible.indexOf('aria-label="打开 AI Hub"')).toBeLessThan(
      visible.indexOf('aria-label="隐藏后台"'),
    );
  });

  it("does not render the Flow Studio action in the conversation title bar", () => {
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, {
      ...baseProps,
      onOpenHub: () => {},
      onToggleFiles: () => {},
    }));

    expect(html).not.toContain('aria-label="打开 Flow Studio"');
    expect(html).not.toContain("chat-header-action--flow-studio");
  });

  it("marks the appearance action active while its panel is open", () => {
    const html = renderToStaticMarkup(
      createElement(ChatHeaderActions, { ...baseProps, appearanceOpen: true }),
    );

    expect(html).toContain("chat-header-action--appearance is-active");
  });

  it("renders an active file-workspace action only when it is available", () => {
    const hidden = renderToStaticMarkup(createElement(ChatHeaderActions, baseProps));
    const visible = renderToStaticMarkup(createElement(ChatHeaderActions, {
      ...baseProps,
      filesOpen: true,
      onToggleFiles: () => {},
    }));

    expect(hidden).not.toContain('aria-label="我的文件"');
    expect(visible).toContain('aria-label="我的文件"');
    expect(visible).toContain('aria-expanded="true"');
    expect(visible).toContain("chat-header-action--files is-active");
  });

  it("hides AI Hub in the web header even when the host supplies a bridge", () => {
    vi.mocked(isWebShell).mockReturnValue(true);
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, {
      ...baseProps, onOpenHub: () => {},
    }));
    expect(html).not.toContain("打开 AI Hub");
  });
});
