import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ navigationLayout: "classic", webShell: false }));
vi.mock("../../stores/uiStore", () => ({ useUIStore: (selector: (value: typeof state) => unknown) => selector(state) }));
vi.mock("../../web/webLayout", () => ({
  isWebShell: () => state.webShell,
  hasDesktopWorkspaceLayout: () => !state.webShell,
  useNarrowViewport: () => false,
}));
import ChatHeaderActions from "./ChatHeaderActions";
import { computerManagementAction, DesktopServiceOrigin } from "../../../web-console/computers/ComputerManagementAction";
import UpdateNotice, { type UpdateNoticeApi } from "../updates/UpdateNotice";

const noop = () => {};
const getUpdateStatus: UpdateNoticeApi["getUpdateStatus"] = async () => ({ phase: "idle", currentVersion: "1.0.0" });
const updateApi: UpdateNoticeApi = {
  getUpdateStatus,
  checkForUpdate: getUpdateStatus,
  installUpdate: getUpdateStatus,
  onUpdateStatus: () => noop,
};
const render = () => renderToStaticMarkup(createElement(UpdateNotice, { api: updateApi }, createElement(ChatHeaderActions, {
  appearanceOpen: false, settingsOpen: false,
  onHideToBackground: noop, onToggleAppearance: noop, onOpenSettings: noop,
  onToggleFiles: noop,
  onOpenCollaborationDashboard: noop, onOpenSessionDashboard: noop,
  sessionActions: [
    { id: "changes", label: "变更与计划", group: "workspace", control: createElement("button", { "aria-label": "显示变更与计划" }) },
    { id: "replace-task", label: "更换任务", group: "workspace", control: createElement("button", { "aria-label": "更换任务" }) },
  ],
})));

describe("chat header action layout", () => {
  beforeEach(() => { state.navigationLayout = "classic"; state.webShell = false; });

  it("shares the computer management action between the desktop service and wide Web", () => {
    const props = { appearanceOpen: false, settingsOpen: false };
    const desktop = createElement(DesktopServiceOrigin.Provider, { value: "http://127.0.0.1:3000" },
      createElement(ChatHeaderActions, props));
    const web = createElement(ChatHeaderActions, { ...props, browserActions: [computerManagementAction(noop)] });
    for (const header of [desktop, web]) {
      const html = renderToStaticMarkup(header);
      expect(html.match(/aria-label="电脑管理"/g)).toHaveLength(1);
      expect(html.split('data-header-group="apps"')[1].split('data-header-group="settings"')[0]).toContain('data-header-action="computers"');
    }
  });

  it.each(["classic", "agent-rail", "all-sessions"])("uses the same one-level desktop menu and default pins in %s", navigationLayout => {
    state.navigationLayout = navigationLayout;
    const html = render();
    expect(Array.from(html.matchAll(/class="desktop-header-pin" data-header-action="([^"]+)"/g), match => match[1]))
      .toEqual(["changes", "files", "settings"]);
    expect(html).not.toContain('data-header-action="desktop-live"');
    expect(html).not.toContain("桌面直播");
    expect(html).not.toContain('class="desktop-header-menu__item" data-header-action="changes"');
    expect(html).not.toContain('class="desktop-header-menu__item" data-header-action="files"');
    expect(html).toContain('class="desktop-header-menu__item" data-header-action="replace-task"');
    expect(html).toContain('aria-label="设置"');
    expect(html).toMatch(/aria-label="检查更新"[^>]*><svg[^>]*class="[^"]*lucide-download/);
    expect(html).toContain('aria-label="隐藏后台"');
    expect(html).not.toContain("chat-header-action--codex-release");
    expect(html).toContain("header-action-menu-trigger");
    expect(html.indexOf('aria-label="检查更新"')).toBeGreaterThan(html.indexOf("header-action-menu-trigger"));
    for (const label of ["我的文件", "打开进行中的 Agent 会话", "皮肤", "设置"]) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).not.toContain('aria-label="打开群聊列表"');
    expect(html).not.toContain('aria-label="我的 Bot"');
    expect(html).not.toContain("打开 AI Hub");
    expect(html).not.toContain("chat-header-action--ai-hub");
    expect(html).toContain(">自定义顶栏<");
    expect(html).toContain("lucide-folder-open");
    expect(html).not.toContain("消息接入");
    expect(html).not.toContain("lucide-inbox");
    expect(html).not.toContain('aria-label="切换布局"');
    expect(html).not.toContain("lucide-panel-left");
    expect(html).not.toContain("lucide-panel-right");
  });

  it.each(["classic", "agent-rail", "all-sessions"])("shows web conversation actions directly with %s navigation", navigationLayout => {
    state.navigationLayout = navigationLayout;
    state.webShell = true;
    const html = render();
    expect(html).not.toContain("header-action-menu-trigger");
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('aria-label="检查更新"');
    expect(html).not.toContain('aria-label="更换任务"');
    expect(html).not.toContain('打开 AI Hub');
    for (const label of ["我的文件"]) {
      expect(html).toContain(`aria-label="${label}"`);
    }
  });

  it("pins settings by default while keeping customization available", () => {
    state.navigationLayout = "agent-rail";
    const html = render();
    expect(html).toContain('aria-label="设置"');
    expect(html).not.toContain('class="desktop-header-menu__item" data-header-action="settings"');
    expect(html).toContain('class="desktop-header-pin" data-header-action="settings"');
    expect(html).toContain('aria-label="检查更新"');
  });

  it("exposes task split when the host enables it, including the desktop browser", () => {
    const props = { appearanceOpen: false, settingsOpen: false,
      onHideToBackground: noop, onToggleAppearance: noop, onOpenSettings: noop,
      onOpenSessionDashboard: noop, onOpenTaskSplit: noop };
    const desktop = renderToStaticMarkup(createElement(ChatHeaderActions, props));
    expect(desktop).toMatch(/aria-label="打开任务分屏"[^>]*><svg[^>]*class="[^"]*lucide-columns2/);
    expect(desktop).toContain('aria-label="打开进行中的 Agent 会话"');
    state.webShell = true;
    expect(renderToStaticMarkup(createElement(ChatHeaderActions, props))).toContain('aria-label="打开任务分屏"');
    expect(renderToStaticMarkup(createElement(ChatHeaderActions, { ...props, onOpenTaskSplit: undefined }))).not.toContain('aria-label="打开任务分屏"');
  });

  it("includes the desktop calendar and model quotas in the shared action menu", () => {
    state.navigationLayout = "agent-rail";
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, {
      appearanceOpen: false, settingsOpen: false,
      onHideToBackground: noop, onToggleAppearance: noop, onOpenSettings: noop,
      onOpenCalendar: noop,
      onOpenModelQuotas: noop,
    }));
    expect(html.match(/header-action-menu-trigger/g)).toHaveLength(1);
    expect(html).toContain('aria-label="打开日历"');
    expect(html).toContain('data-header-action="model-quotas"');
    expect(html).toContain('aria-label="打开模型额度"');
  });

  it("uses desktop labels when wide web supplies its own controls", () => {
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, {
      appearanceOpen: false, settingsOpen: false,
      browserActions: [
        { id: "calendar", label: "智能体日历", group: "apps", control: createElement("button", { "aria-label": "打开智能体日历" }) },
        { id: "desktop-live", label: "远程桌面", group: "apps", control: createElement("button", { "aria-label": "打开远程桌面" }) },
        { id: "refresh", label: "刷新页面", group: "workspace", control: createElement("button", { "aria-label": "刷新页面" }) },
      ],
    }));
    expect(html).toContain('data-header-action="calendar" style="--desktop-header-menu-label:&quot;日历&quot;"');
    expect(html).toContain('class="desktop-header-pin" data-header-action="desktop-live"');
    expect(html).toContain('data-header-action="refresh" style="--desktop-header-menu-label:&quot;刷新页面&quot;"');
    expect(html).toContain('aria-label="打开智能体日历"');
  });

  it("keeps the gateway update button when a nested desktop provider is disabled", () => {
    const html = renderToStaticMarkup(createElement(UpdateNotice, { api: updateApi },
      createElement(UpdateNotice, { api: updateApi, enabled: false }, createElement(ChatHeaderActions, {
        appearanceOpen: false, settingsOpen: false, browserActions: [],
      })),
    ));
    expect(html).toContain('aria-label="检查更新"');
  });
});
