import { constants } from "node:fs";
import { access, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { basename, join, resolve, sep } from "node:path";
import { openVikingCoreFile } from "./openviking-core-files.mjs";
import { wikiCoreFile } from "./wiki-core-files.mjs";

const [engine, pythonRoot, pythonPath, destination, model] = process.argv.slice(2);
if (!["openviking", "wiki"].includes(engine) || !pythonRoot || !pythonPath || !destination) {
  throw new Error("Usage: node scripts/memory-upstreams/stage-component.mjs <openviking|wiki> <portable Python directory> <site-packages> <component directory> [embedding.gguf]");
}
const target = resolve(destination);
const binary = process.platform === "win32" ? "python.exe" : join("bin", "python3");
await access(join(pythonRoot, binary), process.platform === "win32" ? constants.F_OK : constants.X_OK);
const module = engine === "wiki" ? "obsidian_wiki.agentroam_service" : "openviking.server.agentroam_bootstrap";
await access(join(pythonPath, ...module.split(".")) + ".py");
if (engine === "openviking" && model) {
  const handle = await import("node:fs/promises").then(fs => fs.open(model));
  try {
    const bytes = Buffer.alloc(4);
    await handle.read(bytes, 0, bytes.length, 0);
    if (bytes.toString() !== "GGUF") throw new Error("OpenViking embedding model must be GGUF");
    if (!process.env.AGENTROAM_EMBEDDING_MODULES) await access(join(pythonPath, "llama_cpp"));
  } finally { await handle.close(); }
}
if (target === resolve(pythonRoot) || target === resolve(pythonPath) || target.startsWith(resolve(pythonRoot) + sep) || target.startsWith(resolve(pythonPath) + sep)) {
  throw new Error("Component output must be separate from its input directories");
}
await mkdir(target, { recursive: true });
const filter = source => !["__pycache__", ".pytest_cache"].includes(basename(source))
  && !source.endsWith(".pyc") && !source.endsWith(".pyo");
await cp(pythonRoot, join(target, "python"), { recursive: true, verbatimSymlinks: true, filter, errorOnExist: true, force: false });
const packagesFilter = engine === "openviking"
  ? source => filter(source) && openVikingCoreFile(resolve(pythonPath), source)
  : source => filter(source) && wikiCoreFile(resolve(pythonPath), source);
await cp(pythonPath, join(target, "packages"), { recursive: true, filter: packagesFilter, errorOnExist: true, force: false });
if (model) {
  await mkdir(join(target, "models"), { recursive: true });
  await cp(model, join(target, "models", basename(model)), { errorOnExist: true, force: false });
}
const embeddingModules = process.env.AGENTROAM_EMBEDDING_MODULES;
const modelDownload = embeddingModules && !model ? JSON.parse(await readFile(
  new URL("./embeddinggemma.json", import.meta.url), "utf8",
)) : undefined;
if (embeddingModules) {
  if (engine !== "openviking") throw new Error("Embedding modules are only supported for OpenViking");
  await access(join(embeddingModules, "node-llama-cpp", "package.json"));
  await cp(embeddingModules, join(target, "node_modules"), { recursive: true, filter, verbatimSymlinks: true, errorOnExist: true, force: false });
  await cp(fileURLToPath(new URL("./embedding.mjs", import.meta.url)), join(target, "embedding.mjs"), { errorOnExist: true, force: false });
}
await writeFile(join(target, "component.json"), JSON.stringify({
  schema: 1, engine, python: join("python", binary), module, pythonPath: "packages",
  ...(model ? { model: join("models", basename(model)) } : {}),
  ...(modelDownload ? { modelDownload } : {}),
  ...(embeddingModules ? { embeddingModule: "embedding.mjs", dimension: Number(process.env.AGENTROAM_EMBEDDING_DIMENSION || "768") } : {}),
}) + "\n", { flag: "wx" });
console.log(`Staged ${engine} memory component at ${target}`);
