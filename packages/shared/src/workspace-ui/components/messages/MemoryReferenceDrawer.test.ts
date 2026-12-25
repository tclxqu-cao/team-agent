import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const component = readFileSync(new URL("./MemoryReferenceDrawer.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("./memory-reference-drawer.css", import.meta.url), "utf8");

describe("memory reference drawer phone layout", () => {
  it("keeps the desktop right-hand drawer and makes the phone dialog edge-to-edge", () => {
    expect(css).toContain("width: min(480px, 100%);");
    const mobile = css.split("@media (max-width: 690px)")[1].split("@media")[0];
    const rule = mobile.match(/:root \.memory-reference-drawer\[open\] \{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toContain("inset: 0;");
    expect(rule).toContain("width: 100%;");
    expect(rule).toContain("height: 100dvh;");
    expect(rule).toContain("border: 0;");
    expect(rule).toContain("border-radius: 0;");
  });

  it("hides an outer shell tab bar on phones and focuses the header rather than the close button", () => {
    expect(component).toContain("useNarrowViewport(691)");
    expect(component).toContain("if (!mobile || host === window) return;");
    expect(component).toContain("host.postMessage({ type: SETTINGS_FULLSCREEN_EVENT, fullscreen }, window.location.origin)");
    expect(component).toContain('window.addEventListener("pagehide", release)');
    expect(component).toContain("<header tabIndex={mobile ? -1 : undefined}>");
    expect(css).toContain(".memory-reference-drawer > header:focus { outline: none; }");
  });
});
