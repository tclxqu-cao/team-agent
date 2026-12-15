import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isSharedRequestOrigin } from "../../../lib/settings/shared-write-request";

describe("update route security contract", () => {
  const check = readFileSync(resolve(__dirname, "check/route.ts"), "utf8");
  const install = readFileSync(resolve(__dirname, "install/route.ts"), "utf8");

  it("keeps update checks background-only and rejects cross-site POST", () => {
    expect(check).toContain("requestCheck()");
    expect(check).toContain('request.headers.get("sec-fetch-site") === "cross-site"');
    expect(check).toContain("status: 202");
  });

  it("checks the console port even if Next supplied an internal URL", () => {
    const url = "http://localhost:3000/api/update/check";
    expect(isSharedRequestOrigin(new Request(url, { headers: { host: "localhost:43874", origin: "http://localhost:43874" } }))).toBe(true);
    expect(isSharedRequestOrigin(new Request(url, { headers: { host: "localhost:43874", origin: "http://localhost:3000" } }))).toBe(false);
    expect(check).toContain("isSharedRequestOrigin(request)");
    expect(install).toContain("isSharedRequestOrigin(request)");
  });

  it("does not accept a renderer supplied URL, hash, or version", () => {
    expect(install).toContain("update install does not accept parameters");
    expect(install).not.toMatch(/body\.(?:url|sha256|version)/);
    expect(install).toContain('request.headers.get("sec-fetch-site") === "cross-site"');
  });
});
