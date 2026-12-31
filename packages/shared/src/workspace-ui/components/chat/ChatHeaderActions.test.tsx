import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../web/webLayout", () => ({
  isWebShell: () => false,
  hasDesktopWorkspaceLayout: () => true,
  useNarrowViewport: () => false,
}));

import ChatHeaderActions from "./ChatHeaderActions";

describe("workspace and settings controls", () => {
  const action = { id: "changes", label: "变更与计划", group: "workspace",
    control: createElement("button", { "aria-label": "显示变更与计划" }) } as const;
  it("keeps session actions in the header and global actions in settings", () => {
    const html = renderToStaticMarkup(createElement(ChatHeaderActions, {
      settingsOpen: false, appearanceOpen: false, onOpenSettings: () => {},
      sessionActions: [action],
    }));
    expect(html).toContain('aria-label="显示变更与计划"');
    for (const label of ["打开日历", "打开模型额度", "电脑管理", "隐藏后台", "打开进行中的 Agent 会话", "打开任务分屏"]) {
      expect(html).not.toContain(`aria-label="${label}"`);
    }
  });
});
