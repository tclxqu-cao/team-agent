import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: {
    "@agent/core/browser": fileURLToPath(new URL("./packages/core/src/browser.ts", import.meta.url)),
    "ca-agent/host": fileURLToPath(new URL("./packages/ca-agent/src/interfaces/host/index.ts", import.meta.url)),
  } },
  test: {
    globals: true,
    environment: "node",
    include: ["packages/**/*.test.ts", "packages/**/*.test.tsx", "scripts/**/*.test.ts", ".agent/skills/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["packages/core/src/**/*.ts"],
    },
  },
});
