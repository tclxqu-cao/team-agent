import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename, dirname, join, resolve } from "node:path";
import { randomInt } from "node:crypto";

const execFileAsync = promisify(execFile);

export interface AutoWorktreeResult {
  path: string;
  name: string;
  repositoryRoot: string;
}

/**
 * Creates a detached worktree beside the selected repository. The timestamp
 * contains milliseconds so two rapid creations remain distinguishable, while
 * the random suffix protects against the rare same-millisecond collision.
 */
export async function createAutoWorktree(directory: string): Promise<AutoWorktreeResult> {
  const requested = resolve(directory);
  let repositoryRoot: string;
  try {
    const result = await execFileAsync("git", ["-C", requested, "rev-parse", "--show-toplevel"]);
    repositoryRoot = resolve(String(result.stdout).trim());
  } catch {
    throw new Error("当前目录不是 Git 项目，无法创建 Worktree");
  }

  const projectName = safeName(basename(repositoryRoot)) || "project";
  const timestamp = formatTimestamp(new Date());
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const name = `${projectName}_agent_${timestamp}_${randomInt(100000, 1000000)}`;
    const target = join(dirname(repositoryRoot), name);
    try {
      await execFileAsync("git", ["-C", repositoryRoot, "worktree", "add", "--detach", target, "HEAD"]);
      return { path: target, name, repositoryRoot };
    } catch (error) {
      // A collision can happen even with the random suffix. Retry with a new
      // suffix, but return the actual git error for other failures.
      if (attempt < 3 && isPathCollision(error)) continue;
      const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
      throw new Error(`创建 Worktree 失败：${detail}`);
    }
  }
  throw new Error("创建 Worktree 失败：目录名冲突");
}

function safeName(value: string): string {
  return value.replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").trim().replace(/\.+$/, "");
}

function formatTimestamp(date: Date): string {
  const pad = (value: number, width: number) => String(value).padStart(width, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1, 2)}${pad(date.getDate(), 2)}${pad(date.getHours(), 2)}${pad(date.getMinutes(), 2)}${pad(date.getSeconds(), 2)}${pad(date.getMilliseconds(), 3)}`;
}

function isPathCollision(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /already exists|File exists|重名|已存在/i.test(message);
}
