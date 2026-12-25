import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import SidebarContentFilter from "./SidebarContentFilter";

describe("SidebarContentFilter", () => {
  it("renders a labelled dropdown button rather than filter tabs", () => {
    const html = renderToStaticMarkup(createElement(SidebarContentFilter, {
      value: "all", counts: { all: 13, bot: 3, group: 2, session: 8 }, onChange: () => {},
    }));
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-label="筛选内容类型"');
    expect(html).toContain('>全部</span>');
    expect(html).not.toContain('role="tab"');
    expect(html).not.toContain('role="tablist"');
  });

  it("marks non-default filter as active", () => {
    const html = renderToStaticMarkup(createElement(SidebarContentFilter, {
      value: "bot", counts: { all: 13, bot: 3, group: 2, session: 8 }, onChange: () => {},
    }));
    expect(html).toContain("is-active");
    expect(html).toContain(">Bot</span>");
  });
});
