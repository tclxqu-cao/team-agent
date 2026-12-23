import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [engine, source, output] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(new URL("./sources.json", import.meta.url), "utf8"));
if (!Object.hasOwn(manifest, engine) || !source || !output) {
  throw new Error("Usage: node scripts/memory-upstreams/build.mjs <openviking|wiki> <source checkout> <wheel output directory>");
}
const spec = manifest[engine];
const cwd = realpathSync(source);
const patch = new URL("./" + engine + ".patch", import.meta.url);
const patchFile = fileURLToPath(patch);

function command(program, args, options = {}) {
  const result = spawnSync(program, args, { cwd, encoding: "utf8", ...options });
  if (result.error) throw result.error;
  return result;
}

const head = command("git", ["rev-parse", "HEAD"]);
if (head.status !== 0 || head.stdout.trim() !== spec.commit) {
  throw new Error("The source checkout must match the pinned upstream commit " + spec.commit);
}
const applied = command("git", ["apply", "--reverse", "--check", patchFile]);
if (applied.status !== 0) {
  const check = command("git", ["apply", "--check", patchFile]);
  if (check.status !== 0) throw new Error(check.stderr.trim());
  const apply = command("git", ["apply", patchFile]);
  if (apply.status !== 0) throw new Error(apply.stderr.trim());
}

const macOpenVikingBuild = engine === "openviking" && process.platform === "darwin";
const build = command("uv", ["build", "--wheel", "--out-dir", resolve(output)], {
  stdio: "inherit",
  env: { ...process.env, ...spec.buildEnvironment,
    ...(macOpenVikingBuild ? {
      MACOSX_DEPLOYMENT_TARGET: process.env.MACOSX_DEPLOYMENT_TARGET || "14.0",
      // Keep the native symbol table aligned for the macOS 27 loader.
      CARGO_PROFILE_RELEASE_STRIP: "none",
      RUSTFLAGS: [process.env.RUSTFLAGS, "-C", "link-arg=-Wl,-fixup_chains"].filter(Boolean).join(" "),
    } : {}) },
});
if (build.status !== 0) process.exit(build.status ?? 1);
