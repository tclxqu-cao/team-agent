import { access, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { basename, join, resolve } from "node:path";

const [modules, output] = process.argv.slice(2);
if (!modules || !output) throw new Error("Usage: node scripts/memory-upstreams/stage-embedding.mjs <node_modules> <embedding component directory>");
const target = resolve(output);
await access(join(modules, "node-llama-cpp", "package.json"));
await mkdir(target, { recursive: true });
await cp(modules, join(target, "node_modules"), {
  recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false,
  filter: path => basename(path) !== "__pycache__" && !path.endsWith(".pyc"),
});
await cp(fileURLToPath(new URL("./embedding.mjs", import.meta.url)), join(target, "embedding.mjs"), { errorOnExist: true, force: false });
const modelDownload = JSON.parse(await readFile(new URL("./embeddinggemma.json", import.meta.url), "utf8"));
await writeFile(join(target, "component.json"), JSON.stringify({
  schema: 1, engine: "embedding", embeddingModule: "embedding.mjs", dimension: 768, modelDownload,
}) + "\n", { flag: "wx" });
