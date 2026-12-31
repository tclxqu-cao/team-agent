import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_PROMPT_FILE_BYTES, PROMPT_UPLOAD_CHUNK_BYTES as chunk, readPromptAttachments } from "@agent/core";
import { AcpAttachmentStore, acpAttachmentBlocks } from "../acp/acp-attachments.js";
import { messagePayloadParam, runOverridesParam } from "../broker/protocol.js";
import { stageCaFiles, stagePromptFiles } from "./prompt-file-attachments.js";
import { appendPromptUpload, authorizePromptUploads, prunePromptUploads } from "./prompt-uploads.js";

const meta = { name: "影片.mov", mimeType: "video/quicktime" };
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "prompt-uploads-"));
  vi.stubEnv("AGENT_NATIVE_RUNTIME_DIR", root);
  vi.stubEnv("HOME", root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("prompt upload storage", () => {
  it("only admits complete files belonging to this device and accepts exact retries", async () => {
    const size = chunk + 1;
    const head = Buffer.alloc(chunk, 0x17);
    const { uploadId } = await appendPromptUpload("device", null, size, 0, head);
    const files = [{ ...meta, size, uploadId }];
    await expect(authorizePromptUploads("device", files)).rejects.toThrow();
    await expect(appendPromptUpload("other", uploadId, size, chunk, Buffer.of(0))).rejects.toThrow();
    await expect(appendPromptUpload("device", uploadId, size, 0, head)).resolves.toEqual({ uploadId, offset: chunk });
    await expect(appendPromptUpload("device", uploadId, size, chunk, Buffer.of(5))).resolves.toEqual({ uploadId, offset: size });
    await expect(appendPromptUpload("device", uploadId, size, chunk, Buffer.of(5))).resolves.toEqual({ uploadId, offset: size });
    await expect(appendPromptUpload("device", uploadId, size, chunk, Buffer.of(6))).rejects.toThrow();
    await expect(authorizePromptUploads("other", files)).rejects.toThrow();
    await expect(authorizePromptUploads("device", [{ ...files[0], size: size - 1 }])).rejects.toThrow();
    await authorizePromptUploads("device", files);
    const payload = messagePayloadParam(JSON.parse(JSON.stringify({ runOptions: { attachments: files } })));
    expect(runOverridesParam({ runOverrides: payload!.runOptions })?.attachments).toEqual(files);
    const staged = await stagePromptFiles(payload!.runOptions!.attachments, "test");
    const path = staged!.paths[0];
    expect((await readFile(path)).equals(Buffer.concat([head, Buffer.of(5)]))).toBe(true);
    if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);
    await writeFile(path, "changed");
    const [ca] = await stageCaFiles(files);
    expect(ca.data).toBe("");
    expect((await stat(ca.localPath)).size).toBe(size);
    const acp = new AcpAttachmentStore();
    try {
      const blocks = await acpAttachmentBlocks(files, acp);
      expect(blocks[0]).toMatchObject({ type: "resource_link", name: meta.name });
      expect(JSON.stringify(blocks)).not.toContain(uploadId);
    } finally { await acp.dispose(); }
    await prunePromptUploads(Date.now() + 8 * 86_400_000);
    await expect(authorizePromptUploads("device", files)).rejects.toThrow();
    expect((await stat(ca.localPath)).size).toBe(size);
  });

  it("refuses bad ids, offsets, mixed data, untrusted paths and oversized files", async () => {
    const file = { ...meta, uploadId: "1".repeat(32), size: MAX_PROMPT_FILE_BYTES };
    expect(readPromptAttachments([file])).toEqual([file]);
    for (const override of [{ uploadId: ".." }, { size: 0 }, { size: file.size + 1 }, { data: "AA==" }, { localPath: "/tmp/other" }]) {
      expect(() => readPromptAttachments([{ ...file, ...override }])).toThrow();
    }
    await expect(appendPromptUpload("device", null, chunk + 1, chunk, Buffer.of(1))).rejects.toThrow();
    await expect(appendPromptUpload("device", null, file.size + 1, 0, Buffer.of(1))).rejects.toThrow();
  });
});
