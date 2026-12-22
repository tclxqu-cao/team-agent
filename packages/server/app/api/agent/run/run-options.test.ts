import { describe, expect, it } from "vitest";
import {
  DEFAULT_CUSTOMER_AGENT_MAX_TOKENS,
  normalizeCustomerAgentRunOptions,
} from "./run-options";

describe("normalizeCustomerAgentRunOptions", () => {
  it("uses server defaults when optional web settings are absent", () => {
    expect(normalizeCustomerAgentRunOptions({})).toEqual({
      maxTokens: DEFAULT_CUSTOMER_AGENT_MAX_TOKENS,
    });
  });

  it("bounds the context window", () => {
    expect(normalizeCustomerAgentRunOptions({ maxTokens: 3_000_000 })).toEqual({
      maxTokens: 2_000_000,
    });
    expect(normalizeCustomerAgentRunOptions({ maxTokens: 1 })).toEqual({
      maxTokens: 8_000,
    });
  });
});
