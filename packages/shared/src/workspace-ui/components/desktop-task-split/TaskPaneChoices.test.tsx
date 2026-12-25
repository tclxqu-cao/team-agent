import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import TaskPaneChoices from "./TaskPaneChoices";

describe("TaskPaneChoices", () => {
  it("includes the terminal entry alongside the existing pane choices", () => {
    const html = renderToStaticMarkup(
      <TaskPaneChoices onTask={() => {}} onDraft={() => {}} onSurface={() => {}} />,
    );

    expect(html).toContain(">终端</span>");
    expect(html).not.toContain("远程桌面");
  });

  it("retains the remote viewer in web split panes", () => {
    vi.stubGlobal("document", { body: { dataset: { webShell: "1" } } });
    try {
      const html = renderToStaticMarkup(<TaskPaneChoices onTask={() => {}} onDraft={() => {}} onSurface={() => {}} />);
      expect(html).toContain(">远程桌面</span>");
    } finally { vi.unstubAllGlobals(); }
  });
});
