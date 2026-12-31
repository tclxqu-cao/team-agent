import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { DesktopLiveStatus } from "../../../../contracts/agent-api";
import { desktopRemoteClient, type RemoteDesktopStatus } from "@agent/remote-desktop/ui/remote-desktop-client";
import SettingsPanel from "../../settings/SettingsPanel";
import { WebRemoteDesktopContext } from "@agent/remote-desktop/ui/browser-live-header-context";
import { DesktopLiveSettingsView } from "@agent/remote-desktop/ui/desktop/DesktopLiveSettings";

const ready: RemoteDesktopStatus = {
  platform: "darwin", supported: true, installed: true, enabled: true, online: true, screen: true, accessibility: true,
};
function render(changes: Partial<RemoteDesktopStatus> = {}, onboarding = false) {
  return renderToStaticMarkup(<DesktopLiveSettingsView status={{ ...ready, ...changes }} onboarding={onboarding}
    pending={null} act={() => {}} error="" />);
}

describe("remote desktop in General settings", () => {
  it("appears once between conversation and voice settings on a host with local controls", () => {
    const client = { read: async () => ready, act: async () => ready };
    const general = renderToStaticMarkup(<WebRemoteDesktopContext.Provider value={client}><SettingsPanel /></WebRemoteDesktopContext.Provider>);
    expect(general).toMatch(/会话.*settings-remote-desktop.*语音唤醒/);
    expect(general.match(/settings-remote-desktop/g)).toHaveLength(1);
    expect(renderToStaticMarkup(<SettingsPanel />)).not.toContain("settings-remote-desktop");
    expect(renderToStaticMarkup(<WebRemoteDesktopContext.Provider value={client}><SettingsPanel modelsOnly /></WebRemoteDesktopContext.Provider>))
      .not.toContain("settings-remote-desktop");
  });

  it("uses the General switch and shows grants without redundant actions or a second dialog", () => {
    const html = render();
    expect(html).toContain('aria-label="桌面直播" class="settings-switch" checked');
    expect(html).toContain("已连接");
    expect(html.match(/已授权/g)).toHaveLength(2);
    expect(html).toContain("重新检测");
    expect(html.indexOf("用于手机远程查看与接管这台电脑")).toBeLessThan(html.indexOf("重新检测"));
    expect(html).toMatch(/role="tooltip"[^>]*>\s*用于手机远程查看与接管这台电脑/);
    expect(html).not.toMatch(/aria-label="去授权|重启桌面端|<dialog|关闭|保存设置/);
  });

  it("offers only missing permissions and only offers restart for enabled capture", () => {
    const disabled = render({ enabled: false, online: false, screen: false, accessibility: null });
    expect(disabled).toContain('aria-label="去授权屏幕录制"');
    expect(disabled).toContain('aria-label="去授权辅助功能"');
    expect(disabled).toContain("待检测");
    expect(disabled).not.toMatch(/重启桌面端|已连接|未连接/);
    const waiting = render({ screen: false });
    expect(waiting).toContain("未连接");
    expect(waiting).toContain("重启桌面端");
    expect(waiting).not.toContain('aria-label="去授权辅助功能"');
    expect(render({ accessibility: false })).not.toContain("重启桌面端");
  });

  it("keeps Windows free of macOS permission controls and retains host diagnostics", () => {
    const html = render({ platform: "win32", screen: false, accessibility: false, unlock: "available",
      component: { version: "v1", path: "remote.exe" } });
    expect(html).toContain("远程解锁服务");
    expect(html).toContain("remote.exe");
    expect(html).toContain("重启授权组件");
    expect(html).not.toMatch(/屏幕录制|辅助功能|去授权/);
    expect(render({ supported: false })).not.toContain('role="switch"');
    expect(render({ installed: false })).toContain("请升级 CLI");
  });

  it("still presents the first-run guide independently", () => {
    const html = render({}, true);
    expect(html).toContain("设置桌面端权限");
    expect(html).toContain('aria-label="手机查看"');
    expect(html).not.toContain("settings-group");
  });

  it("reads native state and acts immediately through the desktop bridge", async () => {
    const status: DesktopLiveStatus = { enabled: false, sessionOnline: false, permissionScreen: "denied", accessibilityTrusted: null, controlState: null };
    const api = {
      desktopLiveSetup: async () => ({ supported: true, needsSetup: true, status }),
      onDesktopLiveStatus: vi.fn(() => vi.fn()), desktopLiveGetStatus: vi.fn(async () => status),
      desktopLiveSetEnabled: vi.fn(async (enabled: boolean) => Object.assign(status, { enabled })),
      desktopLiveOpenPermission: vi.fn(async () => { status.permissionScreen = "granted"; }),
      desktopLiveRecheck: vi.fn(async () => status), desktopLiveRestart: vi.fn(async () => {}),
    };
    const client = desktopRemoteClient(api);
    expect(await client.read()).toMatchObject({ screen: false, accessibility: null, enabled: false });
    expect(api.desktopLiveSetEnabled).not.toHaveBeenCalled();
    expect(await client.act("authorize", "screen")).toMatchObject({ enabled: true, screen: true });
    expect(api.desktopLiveOpenPermission).toHaveBeenCalledWith("screen");
    await client.act("recheck");
    expect(api.desktopLiveRecheck).toHaveBeenCalledOnce();
    expect(await client.act("disable")).toMatchObject({ enabled: false, screen: true });
  });
});
