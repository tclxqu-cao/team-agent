import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./glass.css", import.meta.url), "utf8");

describe("shared glass stylesheet", () => {
  it("gives the directory agent switcher glass material without changing its geometry", () => {
    const selector = ':root[data-skin] .app-sidebar .agent-workspace-switcher:not(.is-vertical)';
    const surface = css.slice(css.indexOf(`${selector} {`)).split("}")[0];
    expect(surface).toContain("background: var(--glass-surface)");
    expect(surface).toContain("backdrop-filter: var(--glass-blur)");
    expect(surface).not.toMatch(/(?:padding|margin|height|width|gap)\s*:/);
  });

  it("keeps the horizontal Agent buttons borderless during hover and selection", () => {
    const buttons = css.match(/\.agent-workspace-switcher:not\(\.is-vertical\) button[^{]*\{[^}]+\}/g) ?? [];
    expect(buttons.join("\n")).toContain("border-color: transparent;");
    expect(buttons.join("\n")).toContain("box-shadow: none;");
    for (const rule of buttons) {
      expect(rule).not.toMatch(/border(?:-color)?: (?!transparent;)|box-shadow: (?!none;)/);
    }
    expect(css).toMatch(/@media \(hover: hover\) and \(pointer: fine\) \{\s*[^{}]*\.agent-workspace-switcher[^{}]*button:hover:not\(\.is-unavailable, \.is-active\)/);
  });

  it("does not change layout metrics or history message visibility", () => {
    const materialOnly = css.split('@media (max-width: 899px)')[0];
    expect(materialOnly).not.toMatch(/(?:^|[;{])\s*(?:padding(?:-\w+)?|margin(?:-\w+)?|width|height|display|position|opacity|filter)\s*:/m);
    expect(css).toContain("color: var(--chat-history-text)");
    expect(css).toContain(".chat-message-bubble--assistant, .message-card");
  });

  it("carries the current skin through desktop workspace pages and panels", () => {
    expect(css).toContain("[data-desktop-workspace] :is(.collab-desktop-overlay, .task-pane-surface-body, .cal-root, .aihub-workspace) {\n  background: var(--glass-workspace-bg)");
    expect(css).toContain(":is(.personal-agent-workspace--desktop, .collab-page, .collab-dashboard, .session-dashboard) {\n  background: transparent");
    const panels = css.slice(css.indexOf(":is(.personal-agent-workspace-sidebar,")).split("}")[0];
    expect(panels).toContain(".personal-agent-inspector");
    expect(panels).toContain("background: var(--glass-surface)");
    expect(panels).toContain("backdrop-filter: var(--glass-blur)");
  });

  it("styles both portaled file and more buttons", () => {
    const mobile = css.split('@media (max-width: 899px)')[1];
    expect(mobile).toContain('.glass-mobile-actions :is(.ui-icon-button, .file-drawer-toggle)');
    expect(mobile).toContain('appearance: none');
    expect(mobile).toContain('padding: 0');
  });

  it("has solid fallbacks and respects reduced transparency", () => {
    expect(css).toContain("@supports not (backdrop-filter: blur(1px))");
    expect(css).toContain("prefers-reduced-transparency: reduce");
    expect(css).toContain("--glass-blur: none");
  });
});
