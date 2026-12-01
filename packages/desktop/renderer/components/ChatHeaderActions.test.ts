import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ChatHeaderActions from "./ChatHeaderActions";
import { isWebShell } from "../web/webLayout";

vi.mock("../stores/uiStore", () => ({
  useUIStore: (selector: (state: { navigationLayout: string }) => unknown) => selector({ navigationLayout: "classic" }),
}));
vi.mock("../web/webLayout", () => ({ isWebShell: vi.fn() }));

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
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, baseProps));

    expect(html.indexOf('aria-label="隐藏后台"')).toBeLessThan(
      html.indexOf('aria-label="皮肤与布局"'),
    );
    expect(html.indexOf('aria-label="皮肤与布局"')).toBeLessThan(
      html.indexOf('aria-label="设置"'),
    );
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

  it("renders the Web Codex release action as an icon-only button", () => {
    vi.mocked(isWebShell).mockReturnValue(true);
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, {
      ...baseProps,
      onReleaseCodex: () => {},
    }));

    expect(html).toContain('aria-label="停止在 AgentRoam 中使用（Codex Desktop 最长约 30 分钟后可用）"');
    expect(html).toContain("chat-header-action--codex-release is-idle");
    expect(html).not.toContain(">停止在 AgentRoam 中使用<");
  });

  it("disables the Codex release action while releasing", () => {
    vi.mocked(isWebShell).mockReturnValue(true);
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, {
      ...baseProps,
      codexReleaseState: "releasing",
      onReleaseCodex: () => {},
    }));

    expect(html).toContain('aria-label="正在停止 AgentRoam 使用此会话"');
    expect(html).toContain("disabled");
  });

  it("states the Codex Desktop wait after AgentRoam stops using the session", () => {
    vi.mocked(isWebShell).mockReturnValue(true);
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, {
      ...baseProps,
      codexReleaseState: "released",
      onReleaseCodex: () => {},
    }));

    expect(html).toContain('aria-label="已停止在 AgentRoam 中使用；Codex Desktop 最长约 30 分钟后可用"');
    expect(html).not.toContain("可在 Codex 桌面端重试");
    expect(html).toContain("disabled");
  });
});
