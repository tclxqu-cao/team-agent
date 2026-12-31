// Run with node scripts/source-layout.mjs from any checkout, including a dirty worktree.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const { workspaces } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const paths = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z", "--", "packages"], {
  cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
});

function isProductionSource(path) {
  const workspace = workspaces.find(prefix => path.startsWith(prefix + "/"));
  if (!workspace) return false;
  const directory = path.slice(workspace.length + 1).split("/", 1)[0];
  if (!/^(src|main|renderer|lib|app|shared|bin|chrome-extension|native|install)$/.test(directory)
    && !/^packages\/server\/(ws-server|shell-platform|shell-integration)\.mjs$/.test(path)) return false;
  return /\.[cm]?[jt]sx?$/.test(path)
    && !/\.(test|spec|d|stories)\.[cm]?[jt]sx?$/.test(path)
    && !/\/(__tests__|tests?|fixtures|__fixtures__|__mocks__|vendor|generated|test-utils|test-support)\//.test(path)
    && existsSync(resolve(root, path));
}

const directories = new Map();
const largeFiles = [];
let files = 0;
let classes = 0;
for (const path of new Set(paths.split("\0"))) {
  if (!isProductionSource(path)) continue;
  const source = readFileSync(resolve(root, path), "utf8");
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  const parent = posix.dirname(path);
  const counts = directories.get(parent) ?? { path: parent, files: 0, classes: 0 };
  files++;
  counts.files++;
  function visit(node) {
    if (ts.isClassDeclaration(node)) {
      counts.classes++;
      classes++;
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  directories.set(parent, counts);
  const lines = file.getLineStarts().length - Number(source.endsWith("\n"));
  if (lines >= 1000) largeFiles.push({ path, lines });
}

// Review signals only. A folder of related definitions may legitimately be large.
const folders = [...directories.values()];
console.log(JSON.stringify({
  files, classes, directories: folders.length,
  manyFiles: folders.filter(item => item.files >= 20).sort((a, b) => b.files - a.files),
  manyClasses: folders.filter(item => item.classes >= 10).sort((a, b) => b.classes - a.classes),
  largeFiles: largeFiles.sort((a, b) => b.lines - a.lines),
}, null, 2));
