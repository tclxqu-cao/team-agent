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

it.each([
  ["preview.png", Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")],
  ["preview.jpg", Buffer.from("ffd8ffe000104a464946000101", "hex")],
])("returns a text-only error for binary image data in %s", async (name, data) => {
  const root = await mkdtemp(join(tmpdir(), "ca-read-binary-"));
  try {
    await writeFile(join(root, name), data);
    const read = new ReadFileTool();
    const ctx = { workingDirectory: root, sessionId: "read" };

    await expect(read.execute({ file_path: name }, ctx)).resolves.toMatchObject({
      isError: true,
      content: expect.stringContaining("contains binary data"),
    });

    // The text reader uses the file contents, so an image suffix alone does not reject a text file.
    const text = "配置说明\nemoji: 📄\nreplacement character: �";
    await writeFile(join(root, name), text);
    await expect(read.execute({ file_path: name }, ctx)).resolves.toEqual({ toolCallId: "", content: text });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
