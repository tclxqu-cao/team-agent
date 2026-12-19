import { afterEach, describe, expect, it, vi } from "vitest";
import { redirectMobileSessionReload, reloadDeployedBuild } from "./reload-deployed-build";

afterEach(() => vi.unstubAllGlobals());

describe("mobile shell and webapp deployed separately", () => {
  function embed(parentPath: string, framePath = "/app/", type = "reload") {
    const replace = vi.fn();
    const shell = {
      location: Object.assign(new URL(parentPath, "https://agent.test"), { replace }),
      matchMedia: () => ({ matches: true }),
      performance: { getEntriesByType: () => [{ type }] },
    };
    vi.stubGlobal("window", {
      parent: Object.assign(shell, { parent: shell }),
      location: new URL(framePath, shell.location),
    });
    return replace;
  }

  it("uses the outer navigation type and replaces an old shell's stale session", () => {
    const replace = embed("/web?session=old");
    expect(redirectMobileSessionReload(false)).toBe(true);
    expect(replace).toHaveBeenCalledWith("https://agent.test/web?view=agents");
  });

  it("avoids a second navigation for a normalized shell or a fresh link", () => {
    const replace = embed("/web?view=agents");
    expect(redirectMobileSessionReload(false)).toBe(false);
    expect(replace).not.toHaveBeenCalled();
    embed("/web?session=target", "/app/", "navigate");
    expect(redirectMobileSessionReload(false)).toBe(false);
  });

  it("does not navigate native shells, unrelated parents or utility frames", () => {
    embed("/web");
    expect(redirectMobileSessionReload(true)).toBe(false);
    embed("/another");
    expect(redirectMobileSessionReload(false)).toBe(false);
    embed("/web", "/app/?view=calendar");
    expect(redirectMobileSessionReload(false)).toBe(false);
  });
});

describe("deployed build reload", () => {
  it("reloads the same-origin shell together with its embedded renderer", () => {
    const parentReload = vi.fn(); const selfReload = vi.fn();
    vi.stubGlobal("window", { location: { origin: "http://100.121.10.115:3000", reload: selfReload }, parent: { location: { origin: "http://100.121.10.115:3000", reload: parentReload } } });
    reloadDeployedBuild();
    expect(parentReload).toHaveBeenCalledOnce();
    expect(selfReload).not.toHaveBeenCalled();
  });

  it("reloads only the renderer when a native parent is in another origin", () => {
    const reload = vi.fn();
    vi.stubGlobal("window", { location: { origin: "https://agent.test", reload }, parent: { get location() { throw new Error("cross-origin frame"); } } });
    reloadDeployedBuild();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("keeps standalone pages self-contained", () => {
    const reload = vi.fn();
    const win: Record<string, unknown> = { location: { origin: "https://agent.test", reload } };
    win.parent = win; vi.stubGlobal("window", win);
    reloadDeployedBuild();
    expect(reload).toHaveBeenCalledOnce();
  });
});
