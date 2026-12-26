import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
  });
});
