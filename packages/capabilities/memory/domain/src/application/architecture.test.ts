import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

it("keeps memory rules and application services independent of storage implementations", () => {
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    const source = readFileSync(resolve(root, file), "utf8");
    expect(source, file).not.toMatch(/better-sqlite3|node:sqlite|\bgetDatabase\b|\.prepare\s*\(|\bCREATE TABLE\b/i);
    expect(source, file).not.toMatch(/@agent\/(?:core|memory-providers)|\/providers\/|\/infrastructure\//);
  }
});
