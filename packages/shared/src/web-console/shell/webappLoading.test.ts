import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const pageSource = readFileSync(new URL("./WebConsole.tsx", import.meta.url), "utf8") + readFileSync(new URL("../../console/console-styles.ts", import.meta.url), "utf8");
const authGateSource = readFileSync(new URL("../computers/AuthGate.tsx", import.meta.url), "utf8") + readFileSync(new URL("../../console/WorkspaceBoot.tsx", import.meta.url), "utf8");
const routeLayoutSource = readFileSync(new URL("../../../../server/app/web/layout.tsx", import.meta.url), "utf8");
const bootCss = readFileSync(new URL("../../console/neural-boot.css", import.meta.url), "utf8");
const rootLayoutSource = readFileSync(new URL("../../../../server/app/layout.tsx", import.meta.url), "utf8");
const webappMainSource = readFileSync(new URL("../../../../webapp/src/main.tsx", import.meta.url), "utf8");
const sharedCss = readFileSync(new URL("../../workspace-ui/styles/global.css", import.meta.url), "utf8");
const iframeSource = readFileSync(new URL("../tabs/WebappTabFrame.tsx", import.meta.url), "utf8");
const webappEntry = readFileSync(new URL("../../../../webapp/index.html", import.meta.url), "utf8");

describe("webapp shell loading state", () => {
  it("keeps loading feedback in the outer shell until the webapp signals ready", () => {
    expect(pageSource).toContain("readWebappReadyMessage(");
    expect(pageSource).toContain("setWebappReady(true)");
    expect(pageSource).toContain("onWorkspaceReady()");
    expect(pageSource).not.toContain('className={`webapp-boot');
    expect(authGateSource).toContain("正在唤醒工作区");
    expect(authGateSource).toContain("children(auth, markWorkspaceReady, workspaceReady)");
    expect(webappMainSource).toContain("announceWebappReady()");
  });

  it("covers the assistant and utility iframe tabs before their React content mounts", () => {
    for (const ref of ["webappFrameRef", "calendarFrameRef"]) {
      expect(pageSource).toMatch(new RegExp(`<WebappTabFrame[^>]*frameRef=\\{${ref}\\}`));
    }
    expect(iframeSource).toContain("readWebappReadyMessage(event, location.origin, source)");
    expect(iframeSource).not.toMatch(/onLoad=\{\(\) => \{\s*setStatus\("ready"\)/);
    expect(webappEntry).toContain('class="boot-dots"');
  });

  it("hands off phone Agents startup only after the frame settles", () => {
    expect(pageSource).toContain("onSettled={onWorkspaceReady} pending={!homeInitialized}");
    expect(pageSource).toContain("showLoading={workspaceReady || (viewportReady && !phoneUi)}");
    expect(iframeSource).toContain('status === "error" || (!pending && (blocked || status === "ready"))');
  });

  it("does not block the shared renderer on a remote font stylesheet", () => {
    expect(sharedCss).not.toContain("fonts.googleapis.com");
    expect(sharedCss).not.toMatch(/^\s*@import\s+(?:url\(\s*)?["']?(?:https?:)?\/\//m);
  });

  it("paints the document dark before route CSS and client hydration", () => {
    expect(rootLayoutSource).toContain('const INITIAL_BACKGROUND = "#070a0b"');
    expect(rootLayoutSource).toContain('themeColor: INITIAL_BACKGROUND, colorScheme: "dark"');
    expect(rootLayoutSource).toContain('style={{ background: INITIAL_BACKGROUND, colorScheme: "dark" }}');
    expect(rootLayoutSource).toContain('background: INITIAL_BACKGROUND');
  });

  it("uses one skin-aware boot surface from server render through workspace readiness", () => {
    expect(routeLayoutSource).toContain('import "@agent/shared/console/neural-boot.css"');
    expect(routeLayoutSource).toContain("webConsoleStore.getPreferences(userId)?.theme");
    expect(routeLayoutSource).toContain('id="web-theme-root"');
    expect(pageSource).toContain('document.getElementById("web-theme-root")?.dataset.webTheme');
    expect(pageSource).toContain("useState<WebThemeId>(readInitialWebThemeId)");
    expect(bootCss).toContain("background: var(--ui-root-bg");
    expect(bootCss).toContain("var(--ui-tab-accent");
    expect(authGateSource).not.toContain("<style jsx>");
  });

  it("honors reduced motion for the loading indicator", () => {
    expect(bootCss).toContain(".neural-boot *::after { animation: none !important; }");
    expect(pageSource).toContain(".terminal-boot-spinner { animation:none !important; }");
  });
});
