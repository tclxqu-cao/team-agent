import { describe, expect, it } from "vitest";
import { unauthorizedLocation } from "./useWebAuth";

describe("web auth routing", () => {
  it("keeps local pairing and sends unauthenticated cloud browsers through login", () => {
    expect(unauthorizedLocation(false, "/web", "?tab=bots")).toBe("/pair");
    expect(unauthorizedLocation(true, "/web", "?tab=bots")).toBe(
      "/login?next=%2Fweb%3Ftab%3Dbots",
    );
  });
});
