import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ReadFileTool } from "./ReadFileTool.js";

it("returns bounded pages, including after an oversized line, with usable continuation offsets", async () => {
  const root = await mkdtemp(join(tmpdir(), "ca-read-page-"));
  try {
    await writeFile(join(root, "large"), ["中".repeat(100_000), ...Array.from({ length: 250 }, (_, i) => `line ${i + 2}`)].join("\n"));
    const read = new ReadFileTool();
    const ctx = { workingDirectory: root, sessionId: "read" };
    const first = await read.execute({ file_path: "large" }, ctx);
    expect(first.metadata?.nextOffset).toBe(201);
    expect(first.content).toContain("line truncated");
    expect(first.content).toContain("line 200\n[More content.");
    const next = await read.execute({ file_path: "large", offset: first.metadata?.nextOffset, limit: 5 }, ctx);
    expect(next.content).toBe("line 201\nline 202\nline 203\nline 204\nline 205\n[More content. Continue with offset=206.]");
    await writeFile(join(root, "wide"), Array(200).fill("界".repeat(1_800)).join("\n"));
    const wide = await read.execute({ file_path: "wide" }, ctx);
    expect(Buffer.byteLength(wide.content)).toBeLessThanOrEqual(32 * 1024);
    expect(wide.metadata?.nextOffset).toBe(7);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
