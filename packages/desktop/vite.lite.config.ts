import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [react()], base: "./", root: "renderer",
  publicDir: resolve(__dirname, "../shared/src/workspace-ui/public"),
  resolve: { alias: { "@agent/core": resolve(__dirname, "../core/src") } },
  build: { outDir: "../renderer-lite-dist", emptyOutDir: true, rollupOptions: { input: resolve(__dirname, "renderer/lite.html") } },
});
