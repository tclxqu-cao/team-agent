import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const application = dirname(fileURLToPath(import.meta.url));
const domain = resolve(application, "../domain");
const bindings = resolve(application, "../bindings");
const sharing = resolve(application, "../sharing");

describe("collaboration DDD boundaries", () => {
  for (const [layer, allowed] of [
    [domain, [domain]],
    [application, [application, domain]],
    [bindings, [bindings]],
    [sharing, [sharing]],
  ] as const) {
    it(`${layer.split("/").slice(-2).join("/")} depends only on inner layers`, () => {
      for (const name of readdirSync(layer).filter(
        (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
      )) {
        const source = readFileSync(resolve(layer, name), "utf8");
        expect(source, name).not.toMatch(/better-sqlite3|\bgetDatabase\b|\.prepare\s*\(|\bCREATE TABLE\b/i);
        for (const match of source.matchAll(
          /(?:from\s*|import\s*\()(["'])([^"']+)\1/g,
        )) {
          const dependency = match[2];
          if (!dependency.startsWith(".")) {
            if (layer === bindings && dependency === "@agent/channel-protocol") continue;
            if ((layer === bindings || layer === sharing) && dependency === "node:crypto") continue;
            if (dependency === "@agent/core" && name === "types.ts") continue;
            if (dependency === "@agent/core" && name === "CollaborationGroup.ts") {
              expect(source).toContain('import { isAgentType } from "@agent/core"');
              continue;
            }
            expect(dependency, `${name}: external dependency`).toBe("zod");
            continue;
          }
          const target = resolve(layer, dependency);
          expect(
            allowed.some((root) => target.startsWith(root + "/")),
            `${name}: ${dependency}`,
          ).toBe(true);
        }
      }
    });
  }
});
