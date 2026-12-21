import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createAutoWorktree } from "./auto-worktree";

const execFileAsync = promisify(execFile);

describe("createAutoWorktree", () => {
  it("creates a detached worktree with a millisecond timestamp name", async () => {
    const parent = await mkdtemp(join(tmpdir(), "agentroam-worktree-test-"));
    const root = join(parent, "demo-project");
    const worktreePaths: string[] = [];
    try {
      await execFileAsync("mkdir", ["-p", root]);
      await execFileAsync("git", ["-C", root, "init", "-q"]);
      await execFileAsync("git", ["-C", root, "config", "user.email", "test@example.com"]);
      await execFileAsync("git", ["-C", root, "config", "user.name", "AgentRoam Test"]);
      await writeFile(join(root, "README.md"), "demo\n");
      await execFileAsync("git", ["-C", root, "add", "README.md"]);
      await execFileAsync("git", ["-C", root, "commit", "-qm", "initial"]);

      const created = await createAutoWorktree(root);
      worktreePaths.push(created.path);
      expect(created.name).toMatch(/^demo-project_agent_\d{17}_\d{6}$/);
      expect(basename(created.path)).toBe(created.name);
      expect(await readFile(join(created.path, "README.md"), "utf8")).toBe("demo\n");
    } finally {
      for (const path of worktreePaths) {
        await execFileAsync("git", ["-C", root, "worktree", "remove", "--force", path]).catch(() => undefined);
      }
      await rm(parent, { recursive: true, force: true });
    }
  });
});
