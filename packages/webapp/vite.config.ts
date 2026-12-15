import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "path";
import { devLocalWebAuthorization, devMobilePairing } from "../../scripts/dev-mobile-pairing.mjs";

// The web shell consumes shared UI and connects to the gateway over HTTP/SSE.
export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, __dirname, "AGENT_"), ...process.env };
  const backend = env.AGENT_DEV_BACKEND_URL || "http://127.0.0.1:3000";
  return {
  plugins: [
    react(),
    devLocalWebAuthorization({ backend }),
    devMobilePairing({ backend, accessUrl: env.AGENT_MOBILE_ACCESS_URL }),
  ],
  base: "./",
  // Shared workspace icons and dictation worklet.
  publicDir: resolve(__dirname, "../shared/src/workspace-ui/public"),
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  resolve: {
    alias: {
      "@agent/core": resolve(__dirname, "../core/src"),
    },
  },
  server: {
    port: 5175,
    allowedHosts: (env.AGENT_WEB_ALLOWED_ORIGINS || "")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean)
      .map((origin) => new URL(origin.includes("://") ? origin : `http://${origin}`).hostname),
    proxy: {
      "/app": { target: backend, changeOrigin: false },
      "/web": { target: backend, changeOrigin: false },
      "/_next": { target: backend, changeOrigin: false },
      "/pair": { target: backend, changeOrigin: false },
      "/pwa": { target: backend, changeOrigin: false },
      "/manifest.webmanifest": { target: backend, changeOrigin: false },
      // Preserve Host so the gateway can validate browser Origin on writes.
      "/api": { target: backend, changeOrigin: false },
      "/ws": { target: backend.replace(/^http/, "ws"), ws: true, changeOrigin: false },
    },
  },
  };
});
