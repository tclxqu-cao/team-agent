import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const component = readFileSync(new URL("./MemoryReferenceDrawer.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("./memory-reference-drawer.css", import.meta.url), "utf8");
const chatView = readFileSync(new URL("../chat/ChatView.tsx", import.meta.url), "utf8");
const globalCss = readFileSync(new URL("../../styles/global.css", import.meta.url), "utf8");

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

  it("keeps the reference entry below the user bubble as a muted hover action", () => {
    const bubbleStart = chatView.indexOf('className={`chat-message-bubble chat-message-bubble--');
    const bubbleEnd = chatView.indexOf("{/* Completed assistant footer remains visible", bubbleStart);
    const messageBubble = chatView.slice(bubbleStart, bubbleEnd);
    const actionsStart = chatView.indexOf('className="msg-actions"');
    const actionsEnd = chatView.indexOf("{/* Queue / Steer controls", actionsStart);
    const actions = chatView.slice(actionsStart, actionsEnd);

    expect(bubbleStart).toBeGreaterThan(-1);
    expect(actionsStart).toBeGreaterThan(bubbleEnd);
    expect(messageBubble).not.toContain("memory-reference-button");
    expect(chatView).toContain("actionPolicy.showCopy || isGoalMessage || userMemoryReference");
    expect(actions).toContain('className="msg-action-button memory-reference-button"');
    expect(actions).toContain('aria-haspopup="dialog"');
    expect(actions).toContain("setOpenMemoryReference({ sessionId: viewSessionId, id: msg.id, text: userMemoryReference })");
    expect(css).toMatch(/\.memory-reference-button\s*\{[^}]*border: 0;[^}]*background: transparent;/s);
    expect(globalCss).toContain(".chat-message-content .msg-actions > .msg-action-button.memory-reference-button[aria-expanded=\"true\"] { opacity: 1; }");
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
