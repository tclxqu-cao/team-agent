import { afterEach, describe, expect, it, vi } from "vitest";
import { OPEN_WORKSPACE_DEVICES, openWebWorkspaceDevices } from "./workspace-window";

afterEach(() => vi.unstubAllGlobals());

describe("web workspace device selection", () => {
  it("opens the chooser in the parent of an embedded cloud workspace", () => {
    const postMessage = vi.fn();
    vi.stubGlobal("location", { origin: "https://account.example.test" });
    vi.stubGlobal("window", { parent: { postMessage } });

    openWebWorkspaceDevices();

    expect(postMessage).toHaveBeenCalledWith({ type: OPEN_WORKSPACE_DEVICES }, "https://account.example.test");
  });

  it("opens the chooser without leaving an embedded computer workspace", () => {
    const postMessage = vi.fn();
    vi.stubGlobal("location", { origin: "https://device.example.test" });
    vi.stubGlobal("window", { parent: { postMessage }, location: { assign: vi.fn() } });

    openWebWorkspaceDevices("https://account.example.test");

    expect(postMessage).toHaveBeenCalledWith({ type: OPEN_WORKSPACE_DEVICES }, "https://device.example.test");
    expect(window.location.assign).not.toHaveBeenCalled();
  });

  it("opens the account chooser from a computer workspace instead of entering the default computer", () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { origin: "https://device.example.test" });
    vi.stubGlobal("document", { body: { dataset: { webWorkspace: "wide" } } });
    vi.stubGlobal("window", { top: { location: { assign } } });

    openWebWorkspaceDevices("https://account.example.test");

    expect(assign).toHaveBeenCalledWith("https://account.example.test/web?view=devices");
  });
});
