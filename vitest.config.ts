import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: [
    { find: "@agent/core/browser", replacement: fileURLToPath(new URL("./packages/core/src/browser.ts", import.meta.url)) },
    { find: /^@agent\/remote-desktop$/, replacement: fileURLToPath(new URL("./packages/capabilities/remote-desktop/index.ts", import.meta.url)) },
    { find: /^@agent\/remote-desktop\/producer$/, replacement: fileURLToPath(new URL("./packages/capabilities/remote-desktop/producer.ts", import.meta.url)) },
    { find: "ca-agent/host", replacement: fileURLToPath(new URL("./packages/agents/ca-agent/src/interfaces/host/index.ts", import.meta.url)) },
  ] },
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
