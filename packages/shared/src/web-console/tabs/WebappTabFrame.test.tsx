import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import WorkspaceTabLoading from "../../console/WorkspaceTabLoading";
import WebappTabFrame from "./WebappTabFrame";

function renderFrame(tab: "webapp" | "bots" | "calendar", blocked = false, showLoading = true) {
  return renderToStaticMarkup(createElement(WebappTabFrame, {
    tab, frameRef: createRef<HTMLIFrameElement>(), src: "/app/", title: tab, onLoad: vi.fn(), blocked, showLoading,
  }));
}

describe("workspace tab loading", () => {
  it.each(["webapp", "bots", "calendar"] as const)("covers the %s frame while its module loads", tab => {
    const html = renderFrame(tab);
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('visibility:hidden');
    expect(html).toContain(renderToStaticMarkup(createElement(WorkspaceTabLoading, { tab, overlay: true })));
    expect(html.match(/role="status"/g)).toHaveLength(1);
  });

  it("leaves device selection accessible when Agents cannot start", () => {
    expect(renderFrame("webapp", true)).not.toContain('role="status"');
  });

  it("does not paint a second status while the phone's startup overlay owns loading", () => {
    const html = renderFrame("webapp", false, false);
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('visibility:hidden');
    expect(html).not.toContain('role="status"');
  });

});
