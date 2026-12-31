#!/usr/bin/env node
// electron-builder walks node_modules symlinks and rejects any file whose real
// path escapes packages/desktop — every @agent/* dependency is a workspace
// symlink, so packaging replaces each link with a real copy of exactly what the
// desktop runtime needs (package.json + dist, declaration maps out).
import { cp, lstat, mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const outputIndex = process.argv.indexOf("--desktop-root");
const output = outputIndex < 0 ? undefined : process.argv[outputIndex + 1];
if (outputIndex >= 0 && (!output || output.startsWith("--"))) throw new Error("--desktop-root requires a directory");
const desktopRoot = output ? resolve(output) : join(repoRoot, "packages", "desktop");

// A previous packaging run may have left a real copy of this retired package.
await rm(join(desktopRoot, "node_modules/@agent/messaging"), { recursive: true, force: true });

const packages = await Promise.all([
  "core", "capabilities/remote-desktop", "capabilities/computer-use", "agents/native-runtime", "agents/ca-agent",
  "capabilities/memory/domain", "capabilities/memory/providers", "capabilities/memory/runtime",
].map(async (directory) => {
  const source = join(repoRoot, "packages", directory);
  const { name, files } = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  const link = join(desktopRoot, "node_modules", ...name.split("/"));
  // The link must stay inside packages/<directory>; anything else is a stale or
  // hand-edited symlink and replacing it would silently delete unrelated files.
  const expected = await realpath(source);
  const linkStat = await lstat(link).catch(() => null);
  if (linkStat?.isSymbolicLink()) {
    const real = await realpath(link);
    if (!real.startsWith(expected)) {
      console.error(`[stage-agent-packages] symlink target ${real} is unexpected — aborting`);
      process.exit(1);
    }
    await rm(link, { recursive: true, force: true });
  } else if (linkStat?.isDirectory()) {
    console.log(`[stage-agent-packages] ${link} already staged — refreshing`);
    await rm(link, { recursive: true, force: true });
  }
  return { name, link, source: expected, files };
}));

for (const { link, source } of packages) await mkdir(join(link, ".."), { recursive: true });

for (const { name, link, source, files } of packages) {
  await cp(source, link, {
    recursive: true,
    filter: (from) => {
      const path = relative(source, from).split(sep).join("/");
      if (path === "node_modules" || path.startsWith("node_modules/")) return false; // hoisted deps stay at the root
      if (path.endsWith(".d.ts.map") || path.endsWith(".js.map")) return false;
      if (!path || path === "package.json" || !Array.isArray(files)) return true;
      return files.some(entry => path === entry || path.startsWith(entry + "/") || entry.startsWith(path + "/"));
    },
  });
  const staged = await stat(join(link, "dist", name === "ca-agent" ? "cli.js" : "index.js"));
  console.log(`[stage-agent-packages] staged real copy of ${name} (${Math.round(staged.size / 1024)} KB entry point)`);
}
