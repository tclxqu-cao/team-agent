import type { BrowserWindow, BrowserWindowConstructorOptions, HandlerDetails, Session } from "electron";
import { describe, expect, it, vi } from "vitest";
import { httpLink, installMessageLinkPopups, parseInstalledBrowsers } from "./message-link-browser.js";

describe("message link browser", () => {
  it("accepts web addresses and rejects other protocols and embedded credentials", () => {
    expect(httpLink("https://example.test/docs?tab=1#title")).toBe("https://example.test/docs?tab=1#title");
    expect(httpLink("http://intranet.example")).toBe("http://intranet.example/");
    for (const value of ["about:blank", "file:///tmp/site.html", "https://user:pass@example.test", null]) {
      expect(httpLink(value)).toBeNull();
    }
  });

  it("deduplicates Windows registry entries and distinguishes browsers with the same name", () => {
    const edge = { path: "C:\\Program Files\\Edge\\msedge.exe", name: "Microsoft Edge" };
    const otherEdge = { path: "C:\\Browsers\\Edge\\msedge.exe", name: "Microsoft Edge" };
    expect(parseInstalledBrowsers(JSON.stringify([
      edge, { ...edge, path: edge.path.toUpperCase() }, otherEdge, { path: "browser.exe", name: "relative" },
    ]), "win32")).toEqual([
      { ...otherEdge, name: "Microsoft Edge (C:\\Browsers\\Edge)" },
      { ...edge, name: "Microsoft Edge (C:\\Program Files\\Edge)" },
    ]);
  });

  it("loads links in a sandboxed window with a separate browser session", () => {
    const openHandler = vi.fn();
    const owner = {
      isFullScreen: () => false,
      webContents: { setWindowOpenHandler: openHandler },
    } as unknown as BrowserWindow;
    const browserSession = {} as Session;
    const loadURL = vi.fn(async () => {});
    const newWindow = vi.fn(function (_options: BrowserWindowConstructorOptions) {
      return { webContents: { on: vi.fn(), setWindowOpenHandler: vi.fn() }, loadURL };
    });

    installMessageLinkPopups(owner, newWindow as unknown as typeof BrowserWindow, browserSession);
    const open = openHandler.mock.calls[0][0] as (details: Pick<HandlerDetails, "url">) => unknown;
    expect(open({ url: "file:///tmp/site.html" })).toEqual({ action: "deny" });
    expect(newWindow).not.toHaveBeenCalled();
    expect(open({ url: "https://example.test/" })).toEqual({ action: "deny" });
    expect(newWindow.mock.calls[0][0].webPreferences).toEqual({
      session: browserSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
    });
    expect(loadURL).toHaveBeenCalledOnce();
    expect(loadURL).toHaveBeenCalledWith("https://example.test/");
  });
});
