import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GlobTool } from "../tools/builtin/files/GlobTool.js";
import { GrepTool } from "../tools/builtin/files/GrepTool.js";

it("uses changing project ignore rules for both tools, even for tracked files", async () => {
  const root = await mkdtemp(join(tmpdir(), "ca-search-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: root });
    await mkdir(join(root, "generated output"));
    await mkdir(join(root, "dist"));
    await writeFile(join(root, "source.ts"), "search_marker\n");
    await writeFile(join(root, "generated output", "bundle.js"), "search_marker\n");
    await writeFile(join(root, "dist", "kept.js"), "search_marker\n");
    execFileSync("git", ["add", "--", "generated output/bundle.js"], { cwd: root });
    const ctx = { workingDirectory: root, sessionId: "search" };
    const grep = new GrepTool();
    const glob = new GlobTool();
    expect((await glob.execute({ pattern: "**/*" }, ctx)).content).toContain("bundle.js");
    await writeFile(join(root, ".gitignore"), "generated output/\n");
    expect((await glob.execute({ pattern: "**/*" }, ctx)).content).toBe("dist/kept.js\nsource.ts");
    const match = await grep.execute({ pattern: "search_marker" }, ctx);
    expect(match.content).toContain("source.ts:1");
    expect(match.content).toContain("dist/kept.js:1");
    expect(match.content).not.toContain("bundle.js");
    expect((await grep.execute({ pattern: "search_marker", path: "generated output/bundle.js" }, ctx)).content)
      .toContain("bundle.js:1");
    await writeFile(join(root, ".gitignore"), "");
    expect((await glob.execute({ pattern: "**/*" }, ctx)).content).toContain("bundle.js");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("does not exclude directories by name outside Git", async () => {
  const root = await mkdtemp(join(tmpdir(), "ca-search-plain-"));
  try {
    await mkdir(join(root, "node_modules"));
    await writeFile(join(root, "node_modules", "example.txt"), "search_marker\n");
    const ctx = { workingDirectory: root, sessionId: "plain-files" };
    expect((await new GlobTool().execute({ pattern: "**/*.txt" }, ctx)).content).toBe("node_modules/example.txt");
    expect((await new GrepTool().execute({ pattern: "search_marker" }, ctx)).content).toContain("node_modules/example.txt:1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
