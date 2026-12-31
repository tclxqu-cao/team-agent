import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const result = await Bun.build({
  entrypoints: [resolve(root, "src/interfaces/tui/legacy/agent-tui.mjs")],
  outdir: resolve(root, "dist"),
  naming: "terminal.js",
  target: "node",
  format: "esm",
  minify: true,
  external: ["better-sqlite3", "bun:sqlite"],
  define: { "process.env.DEV": JSON.stringify("false") },
  plugins: [{
    name: "disable-ink-react-devtools",
    setup(build) {
      build.onResolve({ filter: /^react-devtools-core$/ }, () => ({
        path: "react-devtools-core",
        namespace: "agentroam-production-shim",
      }));
      build.onLoad({ filter: /.*/, namespace: "agentroam-production-shim" }, () => ({
        contents: "export default { connectToDevTools() {} };",
        loader: "js",
      }));
    },
  }],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exitCode = 1;
} else {
  const output = result.outputs[0];
  console.log(`bundled agent-tui inside ca-agent: ${output.size} bytes`);
}
