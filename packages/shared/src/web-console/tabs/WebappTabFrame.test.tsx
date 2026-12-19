import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import WorkspaceTabLoading from "../../console/WorkspaceTabLoading";
import ModelQuotasPage from "../../workspace-ui/components/settings/ModelQuotasPage";
import WebappTabFrame from "./WebappTabFrame";

function renderFrame(tab: "webapp" | "bots" | "calendar" | "model-quotas", blocked = false) {
  return renderToStaticMarkup(createElement(WebappTabFrame, {
    tab, frameRef: createRef<HTMLIFrameElement>(), src: "/app/", title: tab, onLoad: vi.fn(), blocked,
  }));
}

describe("workspace tab loading", () => {
  it.each(["webapp", "bots", "calendar", "model-quotas"] as const)("covers the %s frame while its module loads", tab => {
    const html = renderFrame(tab);
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('visibility:hidden');
    expect(html).toContain(renderToStaticMarkup(createElement(WorkspaceTabLoading, { tab, overlay: true })));
    expect(html.match(/role="status"/g)).toHaveLength(1);
  });

  it("leaves device selection accessible when Agents cannot start", () => {
    expect(renderFrame("webapp", true)).not.toContain('role="status"');
  });

  it("continues the same animation for quota data without exposing the page header or empty cards", () => {
    const html = renderToStaticMarkup(createElement(ModelQuotasPage));
    expect(html).toBe(renderToStaticMarkup(createElement(WorkspaceTabLoading, { tab: "model-quotas" })));
    expect(html).toContain("正在读取模型额度");
    expect(html).toContain('class="tab-loader-orbit orbit-outer"');
    expect(html).not.toContain("model-quotas-header");
    expect(html).not.toContain("model-quotas-card");
  });
});
