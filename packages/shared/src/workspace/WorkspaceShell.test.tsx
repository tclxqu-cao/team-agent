import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import WorkspaceShell from "./WorkspaceShell";
import WorkspaceTabs from "./WorkspaceTabs";

const layout = { desktopLayout: true, viewportHeight: "100dvh", sidebarCollapsed: false, sidebarDragging: false };

describe("shared workspace shell", () => {
  it("leaves the header space to the work area when there are no extra tabs", () => {
    const html = renderToStaticMarkup(<WorkspaceShell {...layout}><main>会话</main></WorkspaceShell>);
    expect(html).toContain("padding-top:0");
    expect(html).not.toContain("has-workspace-tabs");
    expect(html).not.toContain('aria-label="工作页签"');
  });

  it("keeps the active tab and its close control in the same styled container", () => {
    const tabs = <WorkspaceTabs brand="AgentRoam" activeId="bots" onSelect={() => {}} onClose={() => {}}
      tabs={[{ id: "assistant", title: "智能助手" }, { id: "bots", title: "我的 Bot", closable: true }]}
      toolbar={<button>更多功能</button>} />;
    const html = renderToStaticMarkup(<WorkspaceShell {...layout} tabs={tabs}><main>会话</main></WorkspaceShell>);
    expect(html).toContain("has-workspace-tabs");
    expect(html).toContain("padding-top:var(--workspace-tab-bar-height, 52px)");
    const activeTab = html.match(/class="collab-desktop-tab is-active"[^>]*>(.*?)<\/div>/)?.[1];
    expect(activeTab).toContain('aria-current="page"');
    expect(activeTab).toContain('aria-label="关闭我的 Bot"');
    expect(html).toMatch(/<nav[^>]*>.*<button>更多功能<\/button><\/nav>/);
  });
});
