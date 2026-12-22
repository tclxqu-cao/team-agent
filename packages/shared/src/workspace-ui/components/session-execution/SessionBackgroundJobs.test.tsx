import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import SessionBackgroundJobs from "./SessionBackgroundJobs";

describe("SessionBackgroundJobs", () => {
  it("starts with only the OpenCode trigger and waits for the panel to open", () => {
    const html = renderToStaticMarkup(createElement(SessionBackgroundJobs, { sessionId: "s", agentType: "opencode" }));
    expect(html).toContain("后台任务");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("读取中");
    expect(html).not.toContain("background-jobs__panel");
  });

  it("keeps the DeepSeek Harness job counter active while collapsed", () => {
    const html = renderToStaticMarkup(createElement(SessionBackgroundJobs, { sessionId: "s", agentType: "deepseek-harness" }));
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("读取中");
  });
});
