import { execFile } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function gitFiles(root: string, signal: AbortSignal): Promise<string[] | undefined> {
  try {
    const list = async (flags: string[]) => {
      const { stdout } = await exec("git", ["-c", "core.fsmonitor=false", "ls-files",
        "--cached", "--exclude-standard", "-z", ...flags, "--", "."], {
        cwd: root, signal, maxBuffer: 32 * 1024 * 1024, windowsHide: true,
      });
      return stdout.split("\0").filter(Boolean);
    };
    const [files, ignoredTracked] = await Promise.all([list(["--others"]), list(["--ignored"])]);
    const ignored = new Set(ignoredTracked);
    return [...new Set(files.filter(file => !ignored.has(file)))];
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    if (failure.code === "ENOENT" || /not a git repository/i.test(failure.stderr ?? "")) return undefined;
    throw error;
  }
}

export async function* searchFiles(root: string, options: {
  signal: AbortSignal;
  recursive?: boolean;
  hidden?: boolean;
}): AsyncGenerator<string> {
  const { signal, recursive = true, hidden = false } = options;
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return;
  const files = await gitFiles(root, signal);
  if (files) {
    const canonicalRoot = await realpath(root);
    for (const file of files) {
      signal.throwIfAborted();
      const parts = file.split("/");
      if (isAbsolute(file) || (!recursive && parts.length > 1) ||
          parts.some(part => part === ".." || (!hidden && part.startsWith(".")))) continue;
      const path = join(root, ...parts);
      const canonical = await realpath(path).catch(() => undefined);
      // Git can list a tracked path that has since been replaced by a symlink.
      if (canonical !== resolve(canonicalRoot, ...parts)) continue;
      if ((await lstat(path).catch(() => undefined))?.isFile()) yield path;
    }
    return;
  }

  async function* walk(directory: string): AsyncGenerator<string> {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      signal.throwIfAborted();
      if (!hidden && entry.name.startsWith(".")) continue;
      const path = join(directory, entry.name);
      if (entry.isFile()) yield path;
      else if (recursive && entry.isDirectory()) yield* walk(path);
    }
  }
  yield* walk(root);
}
