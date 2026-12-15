import { describe, expect, it } from "vitest";
import { formatCodexAccountQuotas } from "./codex-account-quotas";

const readAt = "2026-12-15T00:00:00.000Z";

describe("formatCodexAccountQuotas", () => {
  it("formats reported buckets and real windows without repeating the legacy bucket", () => {
    const primary = { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_797_892_800 };
    const secondary = { usedPercent: 100, windowDurationMins: 10_080, resetsAt: null };
    const codex = { limitId: "codex", primary, secondary };
    const reading = formatCodexAccountQuotas({
      accountId: "server-private",
      rateLimits: codex,
      rateLimitsByLimitId: { codex, review: { limitName: "Code review", primary: { usedPercent: 0 } } },
    }, readAt);
    expect(reading).toEqual({
      status: "ready",
      sources: [
        { name: "Codex 用量", status: "ready", readAt, metrics: [
          { label: "5 小时窗口", value: "75% 剩余", remainingPercent: 75, resetsAt: new Date(primary.resetsAt * 1_000).toISOString() },
          { label: "7 天窗口", value: "0% 剩余", remainingPercent: 0, resetsAt: undefined },
        ] },
        { name: "Code review", status: "ready", readAt, metrics: [
          { label: "主要窗口", value: "100% 剩余", remainingPercent: 100, resetsAt: undefined },
        ] },
      ],
    });
  });

  it("accepts a legacy credits-only response without suggesting a percentage", () => {
    const reading = formatCodexAccountQuotas({
      rateLimits: { primary: null, credits: { unlimited: false, balance: "4.50" } },
    }, readAt);
    expect(reading.sources[0].metrics).toEqual([{ label: "剩余积分", value: "4.50" }]);
  });

  it("skips a missing or invalid window", () => {
    expect(formatCodexAccountQuotas({
      rateLimits: { primary: { usedPercent: -1 }, secondary: null },
    }, readAt)).toEqual({ status: "unsupported", sources: [] });
  });
});
