import { describe, expect, it } from "vitest";
import { SESSION_DASHBOARD_TAB, withSessionDashboard, REMOTE_DESKTOP_TAB, withRemoteDesktopTab } from "./console-tabs";
import { parseWorkspaceSnapshot, restoreWorkspaceTabs } from "./console-tabs";

it("keeps the session Dashboard available as a single tab", () => {
  const tabs = withSessionDashboard([]);
  expect(tabs).toEqual([SESSION_DASHBOARD_TAB]);
  expect(withSessionDashboard(tabs)).toBe(tabs);
});

it("drops retired messaging tabs and restores the assistant when it was selected", () => {
  const chat = { id: "webapp-agent", title: "Assistant", kind: "webapp" as const };
  const saved = parseWorkspaceSnapshot(JSON.stringify({
    tabs: [chat, { id: "messaging", title: "消息接入", kind: "messaging" }, REMOTE_DESKTOP_TAB],
    activeTerminalId: "messaging",
  }));
  expect(saved).toEqual({ tabs: [chat, REMOTE_DESKTOP_TAB], activeTerminalId: null });
  expect(restoreWorkspaceTabs(saved, [], [chat])).toEqual([chat, REMOTE_DESKTOP_TAB]);
});

describe("workspace refresh recovery", () => {
  const chat = { id: "webapp-agent", title: "Assistant", kind: "webapp" as const };
  it.each(["bots", "collaboration-dashboard", "collaboration"])("drops retired %s tabs on refresh", kind => {
    const oldTab = { id: kind, kind, title: "旧页签", groupId: "example" };
    const saved = parseWorkspaceSnapshot(JSON.stringify({
      tabs: [chat, oldTab, REMOTE_DESKTOP_TAB],
      activeTerminalId: oldTab.id,
    }));
    expect(saved?.tabs).toEqual([chat, REMOTE_DESKTOP_TAB]);
    expect(restoreWorkspaceTabs(saved, [], [chat])).toEqual([chat, REMOTE_DESKTOP_TAB]);
  });
  it("restores tab order and selection without rerunning a command", () => {
    const saved = parseWorkspaceSnapshot(JSON.stringify({ tabs: [chat, REMOTE_DESKTOP_TAB, { id: "t-1", title: "shell", initialCommand: "dangerous-command" }], activeTerminalId: "remote-desktop" }));
    expect(saved?.activeTerminalId).toBe("remote-desktop");
    expect(saved?.tabs[2]).not.toHaveProperty("initialCommand");
    expect(restoreWorkspaceTabs(saved, [{ id: "t-1", title: "renamed", status: "detached" }], [chat]).map(tab => tab.id)).toEqual(["webapp-agent", "remote-desktop", "t-1"]);
  });
  it("drops closed terminals, preserves utilities and discovers live terminals", () => {
    const saved = { tabs: [chat, { id: "old", title: "old" }, REMOTE_DESKTOP_TAB], activeTerminalId: "old" };
    expect(restoreWorkspaceTabs(saved, [{ id: "old", title: "old", status: "closed" }, { id: "new", title: "new", status: "active" }], [chat]).map(tab => tab.id)).toEqual(["webapp-agent", "remote-desktop", "new"]);
  });
  it("keeps docked session terminals in their conversations when restoring tabs", () => {
    const docked = { id: "t-session-work", title: "会话终端" };
    const saved = { tabs: [chat, docked], activeTerminalId: docked.id };
    expect(restoreWorkspaceTabs(saved, [{ ...docked, status: "detached" }], [chat])).toEqual([chat]);
  });
  it("ignores malformed storage and unsupported or duplicate tabs", () => {
    expect(parseWorkspaceSnapshot("{" )).toBeNull();
    expect(parseWorkspaceSnapshot(JSON.stringify({ tabs: [chat, chat, { id: "bad", title: "bad", kind: "unknown" }] }))?.tabs).toEqual([chat]);
  });
});

describe("remote desktop utility tab", () => {
  it("adds a separate tab and preserves the chat and terminal objects", () => {
    const chat = { id: "webapp-agent", title: "智能助手", kind: "webapp" as const };
    const terminal = { id: "t-1", title: "Terminal" };
    const tabs = withRemoteDesktopTab([chat, terminal]);
    expect(tabs).toEqual([chat, terminal, REMOTE_DESKTOP_TAB]);
    expect(tabs[0]).toBe(chat);
    expect(tabs[1]).toBe(terminal);
  });

  it("reuses the remote tab with a fixed title", () => {
    const tabs = withRemoteDesktopTab([{ ...REMOTE_DESKTOP_TAB, title: "任意标题" }]);
    expect(withRemoteDesktopTab(tabs)).toEqual([REMOTE_DESKTOP_TAB]);
  });
});
