import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProfile } from "@agent/core";
import { readModelQuotas } from "./model-quotas";

const key = "sample-api-key-for-tests";
const profile = (id: string, modelId: string, settings: Partial<ModelProfile> = {}): ModelProfile => ({
  id, name: modelId, modelId, provider: "magpie", baseUrl: "https://magpie.example.test/v1", apiKey: key, ...settings,
});
const signal = new AbortController().signal;

afterEach(() => vi.unstubAllGlobals());

describe("model quota readings", () => {
  it("maps Magpie cards to the active account pins and model IDs, without combining balances", async () => {
    const baseModel = { id: "vendor/owner/model", owned_by: "vendor" };
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      expect(init.headers).toMatchObject({ Authorization: `Bearer ${key}` });
      const request = new URL(url);
      if (request.pathname === "/v1/magpie/limit") return Response.json({ limited: false });
      if (request.pathname === "/v1/models") return Response.json({ data: [baseModel, { id: "alias", owned_by: "vendor" }, { id: "vendor/other", owned_by: "vendor" }] });
      if (request.pathname === "/v1/magpie/accounts") {
        expect(request.searchParams.get("models")).toBe("1");
        return Response.json({ data: [
          { provider: "vendor", pin: "vendor/first", on: true, models: ["owner/model"], user: "person@example.test" },
          { provider: "vendor", pin: "vendor/second", on: true, models: ["owner/model"] },
          { provider: "vendor", pin: "vendor/off", on: false, models: ["owner/model"] },
          { provider: "vendor", pin: "vendor/third", on: true, models: ["other"] },
        ] });
      }
      expect(request.searchParams.get("kept")).toBe("1");
      return Response.json({ data: [
        { provider: "vendor", pin: "vendor/first", user: "person@example.test", plan: "Plan", windows: [{ name: "5 hours", remaining: 0 }] },
        { provider: "vendor", pin: "vendor/second", balance: "$12.50", readError: "timeout", asOf: "2026-12-14T01:02:03Z" },
        { provider: "vendor", pin: "vendor/off", balance: "$900.00" },
        { provider: "vendor", pin: "vendor/third", error: key, windows: [] },
      ] });
    });
    vi.stubGlobal("fetch", fetchMock);
    const results = await readModelQuotas([
      profile("model", baseModel.id), profile("again", baseModel.id), profile("alias", "alias"),
      profile("group", "group/fallback"), profile("other", "vendor/other"),
    ], false, signal);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(results.map(result => result.status)).toEqual(["ready", "ready", "unsupported", "routing", "unavailable"]);
    expect(results[0].sources).toMatchObject([
      { status: "ready", metrics: [{ value: "剩余 0%", remainingPercent: 0 }] },
      { status: "stale", readAt: "2026-12-14T01:02:03.000Z", metrics: [{ value: "$12.50" }] },
    ]);
    expect(results[0].sources[1].metrics[0].remainingPercent).toBeUndefined();
    expect(JSON.stringify(results)).not.toMatch(/person@example|vendor\/first|900\.00|sample-api-key/);
  });

  it("shows the key's real budget even if access to upstream accounts is restricted", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/magpie/limit") ? Response.json({ limited: true, limits: [
      { period: "day", costLimit: 2, costLeft: 0, reset: "2026-12-15T00:00:00Z" },
      { period: "week", models: ["vendor/*"], tokenLimit: 1000, tokensLeft: 450 },
      { period: "week", models: ["other/*"], tokenLimit: 1000, tokensLeft: 600 },
    ] }) : new Response(null, { status: 403 })));
    const [model, group] = await readModelQuotas([profile("model", "vendor/model"), profile("group", "group/default")], true, signal);
    expect(model.sources[0].metrics).toEqual([
      { label: "整把 Key剩余金额", value: "USD 0", resetsAt: "2026-12-15T00:00:00.000Z", remainingPercent: 0 },
      { label: "模型剩余 Token", value: "450", resetsAt: undefined, remainingPercent: 45 },
    ]);
    expect(group.sources[0].metrics).toHaveLength(1);
  });

  it("uses a custom same-origin GET with the saved key and refuses an off-origin path", async () => {
    const fetchMock = vi.fn(async () => Response.json({ data: { total_available: "1250000" } }));
    vi.stubGlobal("fetch", fetchMock);
    const settings = { provider: "openai", baseUrl: "https://relay.example.test/openai/v1" };
    const [balance, refused] = await readModelQuotas([
      profile("relay", "test", { ...settings, balanceQuery: { path: "/api/usage/token", field: "data.total_available", divisor: 500000, unit: "USD" } }),
      profile("off-origin", "test", { ...settings, balanceQuery: { path: "//elsewhere.example.test/secret", field: "data.total_available" } }),
    ], false, signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("https://relay.example.test/api/usage/token", expect.objectContaining({ redirect: "error", headers: expect.objectContaining({ Authorization: `Bearer ${key}` }) }));
    expect(balance.sources[0].metrics).toEqual([{ label: "余额", value: "2.5 USD" }]);
    expect(refused.status).toBe("unsupported");
  });

  it("distinguishes unavailable and not published from a zero remaining API quota", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith("/api/v1/key")) return Response.json({ data: { limit: 5, limit_remaining: 0 } });
      return new Response(null, { status: 403 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const results = await readModelQuotas([
      profile("openrouter", "model", { provider: "openai", baseUrl: "https://openrouter.ai/api/v1" }),
      profile("deepseek", "model", { provider: "deepseek", baseUrl: "" }),
      profile("openai", "model", { provider: "openai", baseUrl: "" }),
    ], true, signal);
    expect(results.map(result => result.status)).toEqual(["ready", "restricted", "unsupported"]);
    expect(results[0].sources[0].metrics[0].value).toBe("USD 0");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["https://openrouter.ai/api/v1/key", "https://api.deepseek.com/user/balance"]);
  });
});
