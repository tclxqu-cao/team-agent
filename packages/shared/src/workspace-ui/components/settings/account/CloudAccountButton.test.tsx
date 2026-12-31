import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import CloudAccountButton from "./CloudAccountButton";

const originalWindow = globalThis.window;

afterEach(() => {
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, "window");
    return;
  }
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: originalWindow });
});

describe("CloudAccountButton", () => {
  it("is hidden when the preload bridge is unavailable", () => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {},
    });

    expect(renderToStaticMarkup(createElement(CloudAccountButton))).toBe("");
  });

  it("renders the desktop account entry from the preload bridge", () => {
    const status = vi.fn(async () => ({
      serviceConfigured: true,
      loggedIn: false,
      tokenPresent: false,
    }));
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: { sharedServiceApi: { cloudAccountStatus: status } },
    });

    const html = renderToStaticMarkup(createElement(CloudAccountButton, { labelled: true }));
    expect(html).toContain('aria-label="服务器账号"');
    expect(html).toContain("服务器账号</span>");
    expect(html).not.toContain("device-token");
    expect(status).not.toHaveBeenCalled();

    const sidebarHtml = renderToStaticMarkup(createElement(CloudAccountButton, { sidebar: true }));
    expect(sidebarHtml).toContain('aria-label="我的账号"');
    expect(sidebarHtml).not.toContain("sidebar-account-name");
    expect(sidebarHtml).toContain("lucide-user-round");
    expect(sidebarHtml).not.toContain("desktop-header-action-label");
  });

  it("renders the same sidebar account entry without the Electron preload bridge", () => {
    Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: {} });
    const html = renderToStaticMarkup(createElement(CloudAccountButton, { sidebar: true, accountName: " ynlpa112 " }));
    expect(html).toContain('aria-label="ynlpa112"');
    expect(html).toContain('data-signed-in="true"');
    expect(html).toContain('class="sidebar-account-avatar" aria-hidden="true">Y</span>');
    const avatar = renderToStaticMarkup(createElement(CloudAccountButton, {
      sidebar: true, accountName: "ynlpa112", accountAvatarUrl: "https://example.test/avatar.png",
    }));
    expect(avatar).toContain('src="https://example.test/avatar.png"');
  });

  it("uses the same clickable account control in both workspace hosts", () => {
    const app = readFileSync(new URL("../../../App.tsx", import.meta.url), "utf8");
    expect(app).toContain("<CloudAccountButton sidebar accountName={browserAccountName}");
    expect(app).not.toContain("<SidebarModelQuotas");
    expect(readFileSync(new URL("./CloudAccountButton.tsx", import.meta.url), "utf8")).not.toContain("日历");
  });
});
