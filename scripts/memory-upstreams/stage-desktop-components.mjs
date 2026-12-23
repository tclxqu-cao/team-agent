import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, cp, lstat, readFile, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const componentNames = ["openviking", "wiki", "embedding"];
const localPython = /^python[\\/](.+)$/;
const pythonTools = [
  /^include(?:\/|$)/,
  /^share\/man(?:\/|$)/,
  /^bin\/(?:pip|idle|pydoc|python3(?:\.13)?-config)/,
  /^lib\/(?:pkgconfig(?:\/|$)|libtcl|tcl|tk9|itcl|thread3)/,
  /^lib\/python3\.13\/(?:ensurepip|idlelib|pydoc_data|tkinter)(?:\/|$)/,
  /^lib\/python3\.13\/lib-dynload\/_tkinter\./,
  /^lib\/python3\.13\/site-packages\/pip(?:-[^/]+\.dist-info)?(?:\/|$)/,
];
const libpython = "lib/libpython3.13.dylib";

function componentPath(root, path) {
  return relative(root, path).split(sep).join("/");
}

async function exists(path) {
  return access(path).then(() => true, () => false);
}

// A standalone interpreter can run without the shared library only when no bundled extension links to it.
async function canOmitLibpython(pythonRoot, packageRoots) {
  const library = resolve(pythonRoot, libpython);
  if (process.platform !== "darwin" || !(await exists(library))) return false;
  try {
    const roots = [pythonRoot, ...packageRoots];
    const entries = await Promise.all(roots.map(root => readdir(root, { recursive: true, withFileTypes: true })));
    const binaries = entries.flat()
      .filter(entry => entry.isFile() && /\.(?:so|dylib|node)$/.test(entry.name))
      .map(entry => resolve(entry.parentPath, entry.name))
      .filter(path => path !== library);
    const { stdout } = await promisify(execFile)("/usr/bin/otool", [
      "-L", resolve(pythonRoot, "bin/python3.13"), ...binaries,
    ], { maxBuffer: 2 * 1024 * 1024 });
    return !/^\s+.*libpython3\.13\.dylib \(/m.test(stdout);
  } catch {
    return false;
  }
}

async function pythonFingerprint(root) {
  const hash = createHash("sha256");
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const paths = entries.map(entry => resolve(entry.parentPath, entry.name)).sort();
  for (const path of paths) {
    const mode = await lstat(path);
    let contents = null;
    if (mode.isSymbolicLink()) {
      contents = await readlink(path);
      const target = relative(root, resolve(dirname(path), contents));
      if (isAbsolute(contents) || target === ".." || target.startsWith(`..${sep}`) || isAbsolute(target)) return undefined;
    } else if (mode.isFile()) {
      contents = createHash("sha256").update(await readFile(path)).digest("hex");
    } else if (!mode.isDirectory()) {
      return undefined;
    }
    hash.update(JSON.stringify([relative(root, path), mode.mode, contents]));
  }
  return hash.digest("hex");
}

export async function stageDesktopMemoryComponents(source, destination, target) {
  const manifests = new Map();
  for (const name of componentNames) {
    try {
      const manifest = JSON.parse(await readFile(resolve(source, name, "component.json"), "utf8"));
      if (manifest.schema !== 1 || manifest.engine !== name) throw new Error(`Invalid ${name} component`);
      manifests.set(name, manifest);
    } catch (error) {
      if (name !== "embedding" || error.code !== "ENOENT") throw error;
    }
  }

  const engines = ["openviking", "wiki"];
  const shared = engines.filter(name => manifests.get(name).pythonRuntime === "shared");
  let pythonSource = shared.length ? resolve(source, "python") : undefined;
  if (!pythonSource && engines.every(name => localPython.test(manifests.get(name).python))) {
    const roots = engines.map(name => resolve(source, name, "python"));
    const fingerprints = await Promise.all(roots.map(pythonFingerprint));
    if (fingerprints[0] && fingerprints[0] === fingerprints[1]) {
      pythonSource = roots[0];
      shared.push(...engines);
    }
  }

  const copyOptions = { recursive: true, verbatimSymlinks: true };
  const sharedPython = resolve(destination, "python");
  const trimPython = target === "darwin-arm64" && shared.length === engines.length
    && await exists(resolve(pythonSource, "bin/python3.13"));
  const omitLibpython = trimPython && await canOmitLibpython(pythonSource,
    engines.map(name => resolve(source, name, manifests.get(name).pythonPath)));
  const trimEmbedding = target === "darwin-arm64" && await exists(resolve(source,
    "embedding/node_modules/@node-llama-cpp/mac-arm64-metal/bins/mac-arm64-metal/llama-addon.node"));
  await rm(sharedPython, { recursive: true, force: true });
  if (pythonSource) {
    await cp(pythonSource, sharedPython, {
      ...copyOptions,
      filter: path => {
        const name = componentPath(pythonSource, path);
        return !(trimPython && pythonTools.some(pattern => pattern.test(name)))
          && !(omitLibpython && name === libpython);
      },
    });
  }
  for (const name of componentNames) {
    const input = resolve(source, name);
    const output = resolve(destination, name);
    await rm(output, { recursive: true, force: true });
    const manifest = manifests.get(name);
    if (!manifest) continue;
    const useShared = shared.includes(name);
    await cp(input, output, {
      ...copyOptions,
      filter: path => {
        const member = componentPath(input, path);
        if (useShared && member === "python") return false;
        if (trimPython && name === "wiki" && /^packages\/pip(?:-[^/]+\.dist-info)?(?:\/|$)/.test(member)) return false;
        return !(trimEmbedding && name === "embedding" && (
          member === "node_modules/typescript" || member === "node_modules/node-llama-cpp/llama/gitRelease.bundle"
        ));
      },
    });
    if (useShared && manifest.pythonRuntime !== "shared") {
      const python = manifest.python.match(localPython)[1];
      await writeFile(resolve(output, "component.json"), JSON.stringify({
        ...manifest, python, pythonRuntime: "shared",
      }, null, 2) + "\n");
    }
  }
}
