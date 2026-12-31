import { afterEach, describe, expect, it, vi } from "vitest";
import { requestEngineSwitch } from "./engine-switch";

afterEach(() => { vi.unstubAllGlobals(); });

describe("switching session engines", () => {
  const target = { id: "next", title: "existing" };
  const body = JSON.stringify({ targetSession: target, threadKey: "thread" });

  it("routes desktop requests through the bridge and marks only recovery requests", async () => {
    const request = vi.fn().mockResolvedValue({ status: 202, body });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("window", { sharedServiceApi: { request } });
    await expect(requestEngineSwitch("a/b ?", "codex", true)).resolves.toEqual({ target, threadKey: "thread" });
    expect(request).toHaveBeenCalledWith("/api/sessions/a%2Fb%20%3F/switch-engine", "POST",
      JSON.stringify({ targetAgentType: "codex", recoverMissing: true }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("preserves same-origin browser credentials and server error details", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('{"error":"session busy"}', { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    await expect(requestEngineSwitch("a", "zcode")).rejects.toThrow("session busy");
    expect(fetch).toHaveBeenCalledWith("/api/sessions/a/switch-engine", {
      method: "POST", headers: { "content-type": "application/json" },
      credentials: "same-origin", body: JSON.stringify({ targetAgentType: "zcode" }),
    });
  });

  it.each(["null", "not json", '{"targetSession":{}}'])("rejects a missing session in %s", async payload => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(payload, { status: 202 })));
    await expect(requestEngineSwitch("a", "codex")).rejects.toThrow("HTTP 202");
  });
});
