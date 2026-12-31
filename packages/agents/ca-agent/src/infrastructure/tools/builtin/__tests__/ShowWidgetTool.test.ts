import { describe, it, expect } from "vitest";
import { ShowWidgetTool } from "../ShowWidgetTool.js";

describe("ShowWidgetTool", () => {
  const tool = new ShowWidgetTool();
  const ctx = { workingDirectory: "/tmp", sessionId: "s1" };

  it("should have correct name and description", () => {
    expect(tool.name).toBe("show_widget");
    expect(tool.description).toContain("custom UI card");
  });

  it("should return widgetId on execute", async () => {
    const result = await tool.execute(
      { widget_type: "storyboard_workbench", data: { shots: [] } },
      ctx,
    );
    expect(result.isError).toBeFalsy();
    expect(result.content).toMatch(/^Widget requested: .*"widgetId"/);
    expect(result.content).not.toContain("raw JSON");
    expect(result.metadata?.showWidget).toEqual({
      widgetId: expect.any(String), widgetType: "storyboard_workbench", data: { shots: [] },
    });
  });

  it.each([
    ["a workspace path", "![preview](/tmp/preview.png)"],
    ["an inline image", "![preview](data:image/jpeg;base64,YWJj)"],
  ])("requests a Markdown widget with %s without echoing its payload", async (_label, content) => {
    const result = await tool.execute({ widget_type: "markdown", data: { content } }, ctx);

    expect(result.isError).toBeFalsy();
    expect(result.content).toMatch(/^Widget requested:/);
    expect(result.content).not.toContain("raw JSON");
    expect(result.content).not.toContain(content);
    expect(result.metadata?.showWidget).toMatchObject({ widgetType: "markdown", data: { content } });
  });

  it.each(["markdown", "unknown"])("explains the JSON fallback for %s without Markdown content", async (widgetType) => {
    const result = await tool.execute({ widget_type: widgetType, data: {} }, ctx);
    expect(result.content).toContain("AgentRoam shows this widget type as raw JSON");
  });

  it("should accept update_id to update existing widget", async () => {
    const result = await tool.execute(
      { widget_type: "storyboard_workbench", data: { shots: [1] }, update_id: "w-123" },
      { workingDirectory: "/tmp", sessionId: "s1" } as any,
    );
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("w-123");
  });

  it("should reject missing widget_type", async () => {
    const result = await tool.execute(
      { data: {} },
      { workingDirectory: "/tmp", sessionId: "s1" } as any,
    );
    expect(result.isError).toBe(true);
  });
});
