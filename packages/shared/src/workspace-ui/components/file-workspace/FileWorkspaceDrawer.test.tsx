import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FileWorkspaceGateway } from "../../../../../core/src/application/file-workspace/FileWorkspaceGateway";
import FileWorkspaceDrawer from "./FileWorkspaceDrawer";

const gateway: FileWorkspaceGateway = {
  request: vi.fn(async () => ({})),
  subscribe: vi.fn(() => () => {}),
};

const baseProps = {
  treeOpen: true,
  gateway,
  cwd: "/work/project",
  selection: null,
  revealRequest: null,
  onSelectPath: () => {},
  onClose: () => {},
  onToggleTree: () => {},
};

describe("FileWorkspaceDrawer", () => {
  it("does not render while closed", () => {
    expect(renderToStaticMarkup(createElement(FileWorkspaceDrawer, { ...baseProps, treeOpen: false }))).toBe("");
  });

  it("renders a standalone preview with a collapsed folder button", () => {
    const html = renderToStaticMarkup(createElement(FileWorkspaceDrawer, {
      ...baseProps, treeOpen: false, selection: { path: "/work/project/specs/design.md" },
    }));
    expect(html).toContain('class="desktop-file-workspace has-preview"');
    expect(html).toContain('role="separator" tabindex="0" aria-orientation="vertical" aria-label="调整文件预览宽度"');
    expect(html).toContain('class="chat-top-bar chat-top-bar--desktop desktop-file-preview-toolbar"');
    expect(html).toContain('class="ui-icon-button" aria-expanded="false"');
    expect(html).toContain('aria-expanded="false" aria-label="在文件树中定位"');
    expect(html).toContain("design.md");
    expect(html).not.toContain("desktop-file-drawer");
  });

  it("renders the tree and preview together when the folder is opened", () => {
    const path = "/work/project/specs/design.md";
    const html = renderToStaticMarkup(createElement(FileWorkspaceDrawer, {
      ...baseProps, cwd: null, selection: { path }, revealRequest: { path, requestId: 1 },
    }));
    expect(html).toContain('class="desktop-file-workspace has-drawer has-preview"');
    expect(html).toContain('class="ui-icon-button is-active" aria-expanded="true"');
    expect(html).toContain('aria-expanded="true" aria-label="收起文件树"');
    expect(html).toContain("等待终端目录…");
    expect(html).not.toContain("请先选择一个项目目录");
  });

  it("shows a files-only drawer in Electron", () => {
    const html = renderToStaticMarkup(createElement(FileWorkspaceDrawer, baseProps));
    expect(html).toContain('aria-label="我的文件"');
    expect(html).toContain('role="separator" tabindex="0" aria-orientation="vertical" aria-label="调整文件面板宽度"');
    expect(html).not.toContain("desktop-file-drawer-cwd");
    expect(html).toContain('class="desktop-file-workspace-close ui-icon-button ui-icon-button--small"');
    expect(html).toContain('aria-label="关闭我的文件"');
    expect(html).toContain('title="关闭"');
    expect(html).toContain('class="desktop-file-drawer-title">文件');
    expect(html).not.toContain('role="tab"');
    expect(html).not.toContain("历史");
    expect(html).toContain("实时同步");
  });

  it("keeps the Web console history tab and its contents", () => {
    const html = renderToStaticMarkup(createElement(FileWorkspaceDrawer, {
      ...baseProps, tabs: { active: "history", onChange: () => {}, history: "终端命令记录" },
    }));
    expect(html).toContain('aria-label="调整文件面板宽度"');
    expect(html).toContain('aria-selected="true" class="is-active">历史');
    expect(html).toContain("终端命令记录");
  });

  it("shows a no-workspace state", () => {
    const html = renderToStaticMarkup(createElement(FileWorkspaceDrawer, { ...baseProps, cwd: null }));
    expect(html).toContain("请先选择一个项目目录");
  });
});
