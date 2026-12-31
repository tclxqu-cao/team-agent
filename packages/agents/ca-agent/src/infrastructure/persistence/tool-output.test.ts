import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ToolOutputStore } from "./tool-output.js";

it("retains bytes across store instances and resolves only in the owning session", async () => {
  const root = await mkdtemp(join(tmpdir(), "ca-tool-output-"));
  try {
    const store = new ToolOutputStore(root);
    const content = "ASCII 中文 😀\n".repeat(8_000);
    const result = await store.limit("owner", { toolCallId: "large", content });
    const id = String(result.metadata?.outputId);
    expect(result.metadata).toMatchObject({ truncated: true, originalBytes: Buffer.byteLength(content) });
    expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(32 * 1024);
    const reopened = new ToolOutputStore(root);
    let recovered = "";
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page = await reopened.read("owner", id, offset);
      recovered += page.content;
      offset = page.nextOffset;
    }
    expect(recovered).toBe(content);
    await expect(reopened.read("other", id, 0)).rejects.toThrow();
    await expect(reopened.read("owner", "../outside", 0)).rejects.toThrow("Invalid tool output ID");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
