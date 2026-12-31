import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RipgrepRunner } from "../../../filesystem/ripgrep.js";
import { GlobTool } from "./GlobTool.js";

const paths = [
  "renderer/App.tsx",
  "renderer/components/Settings.tsx",
  "renderer/components/SamplePanel.tsx",
  "renderer/sampleCard.tsx",
  "renderer/pages/DetailCard.tsx",
  "renderer/components/SampleNotes.ts",
  "outside/SamplePanel.tsx",
];
const temporaryDirectories: string[] = [];
const ripgrep: RipgrepRunner = async () => ({ stdout: paths.join("\n"), stderr: "" });
const missingRipgrep: RipgrepRunner = async () => {
  throw Object.assign(new Error("ripgrep unavailable"), { code: "ENOENT" });
};

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "glob-tool-"));
  temporaryDirectories.push(root);
  await Promise.all(paths.map(async path => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "");
  }));
  return { workingDirectory: root, sessionId: "fixture" };
}

describe.each([
  { backend: "ripgrep", runner: ripgrep },
  { backend: "filesystem fallback", runner: missingRipgrep },
])("GlobTool with $backend", ({ runner }) => {
  it("matches character classes in root and nested filenames", async () => {
    const result = await new GlobTool(runner).execute({ pattern: "renderer/**/*[Ss]ample*.tsx" }, await fixture());

    expect(result.isError).toBeFalsy();
    expect(result.content.split("\n")).toEqual([
      "renderer/components/SamplePanel.tsx",
      "renderer/sampleCard.tsx",
    ]);
  });

  it("preserves a broad file listing when the pattern requests one", async () => {
    const result = await new GlobTool(runner).execute({ pattern: "renderer/**/*.tsx" }, await fixture());

    expect(result.content.split("\n")).toEqual([
      "renderer/App.tsx",
      "renderer/components/SamplePanel.tsx",
      "renderer/components/Settings.tsx",
      "renderer/pages/DetailCard.tsx",
      "renderer/sampleCard.tsx",
    ]);
  });
});

it("counts only matching ripgrep paths toward the result limit", async () => {
  const result = await new GlobTool(ripgrep).execute({ pattern: "renderer/**/*Card.tsx", max_results: 1 }, await fixture());

  expect(result.content.split("\n")).toEqual([
    "renderer/sampleCard.tsx",
    "(results truncated at 1)",
  ]);
});
