import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { groupFixture } from "../../../../../core/src/shared-kernel/__tests__/group";
import CollaborationCreateDialog from "./CollaborationCreateDialog";

describe("collaboration working directory selection", () => {
  const callbacks = { health: [], onClose: vi.fn(), onCreated: vi.fn() };

  it("offers a directory picker and prevents creating a group before a directory is selected", () => {
    const html = renderToStaticMarkup(createElement(CollaborationCreateDialog, callbacks));
    expect(html).toContain('aria-label="选择工作目录" aria-haspopup="dialog"');
    expect(html).toContain('class="collab-directory-picker"');
    expect(html).not.toContain("输入宿主机目录");
    expect(html).toMatch(/type="submit"[^>]*disabled=""/);
  });

  it("shows an existing directory as a selectable path while preserving the edit form", () => {
    const html = renderToStaticMarkup(createElement(CollaborationCreateDialog, {
      ...callbacks, initialGroup: groupFixture(),
    }));
    expect(html).toContain('title="/project"');
    expect(html).toContain('class="app-settings bot-settings collaboration-settings app-settings--workspace"');
    expect(html).toContain('class="app-settings__pane-title">基本设置');
    expect(html).toContain("/project</span>");
    expect(html).not.toContain('value="/project"');
    expect(html).toContain("保存修改");
    expect(html).not.toMatch(/type="submit"[^>]*disabled=""/);
  });

  it("preserves an existing group's choice to link sessions without enabling a supervisor", () => {
    const group = groupFixture();
    group.monitoring = { targets: [{ id: "source", agentType: "codex", title: "原始会话", cwd: "/project" }] };
    const render = () => renderToStaticMarkup(createElement(CollaborationCreateDialog, { ...callbacks, initialGroup: group }));
    expect(render()).toContain('<option value="" selected="">仅关联，不启用监工</option>');
    group.monitoring.supervisorId = group.ownerId;
    expect(render()).toContain(`<option value="${group.ownerId}" selected="">`);
  });

  it("uses the Bot settings header actions and a single scrollable form on a phone", () => {
    vi.stubGlobal("window", { innerWidth: 390 });
    try {
      const html = renderToStaticMarkup(createElement(CollaborationCreateDialog, { ...callbacks, cwd: "/project" }));
      const header = html.split("</header>")[0];
      const formId = html.match(/<form id="([^"]+)"/)?.[1];
      expect(html).toContain('class="app-settings bot-settings collaboration-settings"');
      expect(header).toContain('aria-label="关闭群设置"');
      expect(formId).toBeTruthy();
      expect(header).toContain(`type="submit" form="${formId}"`);
      expect(header).toMatch(/aria-label="创建并打开群"[^>]*><svg[^>]*lucide-check\b/);
      expect(html).not.toContain('aria-label="协作群设置分类"');
      expect(html).not.toContain("<footer");
      expect(html).not.toMatch(/class="settings-group collab-tab-panel[^"]*" hidden/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
