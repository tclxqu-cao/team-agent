import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { memoryScopesForRun } from "./scopes.js";

describe("memoryScopesForRun", () => {
  it("orders scopes narrowest first and always ends with global", () => {
    expect(memoryScopesForRun({ projectRoot: "/repo", sessionId: "s-1", agentId: "a-1" })).toEqual([
      { scope: "session", scopeId: "s-1" },
      { scope: "agent", scopeId: "a-1" },
      { scope: "project", scopeId: resolve("/repo") },
      { scope: "global", scopeId: "" },
    ]);
  });

  it("omits the session scope when there is no session", () => {
    expect(memoryScopesForRun({ projectRoot: "/repo" })).toEqual([
      { scope: "project", scopeId: resolve("/repo") },
      { scope: "global", scopeId: "" },
    ]);
  });

  it("normalises the project root so relative paths cannot split a project's memories", () => {
    const relative = memoryScopesForRun({ projectRoot: "." }).find((ref) => ref.scope === "project");
    expect(relative?.scopeId).toBe(resolve("."));
  });

  it("collapses duplicates from caller-declared scopes", () => {
    const scopes = memoryScopesForRun({
      projectRoot: "/repo",
      sessionId: "s-1",
      extra: [
        { scope: "session", scopeId: "s-1" },
        { scope: "project", scopeId: resolve("/repo") },
        { scope: "agent", scopeId: "a-1" },
      ],
    });

    expect(scopes).toEqual([
      { scope: "session", scopeId: "s-1" },
      { scope: "agent", scopeId: "a-1" },
      { scope: "project", scopeId: resolve("/repo") },
      { scope: "global", scopeId: "" },
    ]);
  });
});
