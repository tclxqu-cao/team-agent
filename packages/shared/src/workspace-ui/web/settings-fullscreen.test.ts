import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONSOLE_CSS } from "../../console/console-styles";

const dialog = readFileSync(new URL("../components/settings/SettingsDialog.tsx", import.meta.url), "utf8");
const shell = readFileSync(new URL("../../web-console/shell/WebConsole.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../styles/settings-dialog.css", import.meta.url), "utf8");
const controls = readFileSync(new URL("../styles/controls.css", import.meta.url), "utf8");

describe("phone settings fullscreen layout", () => {
  it("overrides the global dialog radius with square, full-size phone settings", () => {
    expect(controls).toContain(":root :is(dialog[open], .computer-dialog) { border-radius: 20px;");
    const mobile = css.split("@media (max-width: 690px)")[1];
    const rule = mobile.match(/:root \.app-settings\[open\] \{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toContain("inset: var(--settings-viewport-top, 0px) 0 auto;");
    expect(rule).toContain("width: 100%;");
    expect(rule).toContain("height: var(--settings-viewport-height, 100dvh);");
    expect(rule).toContain("border-radius: 0;");
    expect(rule).toContain("border: 0;");
  });

  it("tells an embedding shell to hide its tab bar on phone viewports and restore it on close", () => {
    expect(dialog).toContain("if (!mobile || host === window) return;");
    expect(dialog).toContain("host.postMessage({ type: SETTINGS_FULLSCREEN_EVENT, fullscreen }, window.location.origin)");
    expect(dialog).toContain('window.addEventListener("pagehide", release)');
    expect(dialog).toContain("window.removeEventListener(\"pagehide\", release)");
  });

  it("lets the shell release tab-bar hiding for the owning settings frame", () => {
    expect(shell).toContain("readSettingsFullscreen(event, window.location.origin)");
    expect(shell).toContain("setSettingsFullscreenOwner");
    expect(shell).toContain('settingsFullscreen ? " is-settings-fullscreen" : ""');
    expect(shell).toContain('frame.addEventListener("load", clear)');
    expect(CONSOLE_CSS).toContain(".web-root.is-settings-fullscreen > .terminal-tabs { display: none; }");
  });

  it("focuses the non-interactive header on phone open instead of outlining a header button", () => {
    expect(dialog).toContain('<header className="app-settings__header" tabIndex={mobile ? -1 : undefined}>');
    expect(css).toContain(".app-settings .app-settings__header:focus { outline: none; }");
  });
});
