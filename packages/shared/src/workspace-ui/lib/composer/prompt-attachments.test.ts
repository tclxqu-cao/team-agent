import { describe, expect, it, vi } from "vitest";
import { MAX_PROMPT_FILE_BYTES, PROMPT_UPLOAD_CHUNK_BYTES as chunk } from "@agent/core/browser";
import { PromptUploader } from "../../../infrastructure/http/prompt-upload";
import { HttpClient } from "../../../infrastructure/http/http-client";
import { encodePromptAttachments, promptAttachmentFiles } from "./prompt-attachments";

const recording = (size: number) => new File([new Uint8Array(size)], "录屏.mov", { type: "video/quicktime" });
const id = "a".repeat(32);
function options(transport: typeof fetch, signal = new AbortController().signal) {
  const uploader = new PromptUploader(new HttpClient(transport));
  return { upload: uploader.upload.bind(uploader), progress: vi.fn(), signal };
}

describe("composer file transport", () => {
  it("retains inline compatibility and restores bytes for small files", async () => {
    const http = vi.fn();
    const files = await encodePromptAttachments([recording(1)], async () => "data:,AQ==", options(http));
    expect(http).not.toHaveBeenCalled();
    expect(files?.[0].data).toEqual("AQ==");
    const [restored] = promptAttachmentFiles(files!);
    expect(await (restored as File).arrayBuffer()).toEqual(Uint8Array.of(1).buffer);
  });

  it("slices a large recording and retries only unacknowledged chunks, preserving references on failure", async () => {
    const file = recording(chunk * 2 + 1);
    const encode = vi.fn();
    const offsets: number[] = [];
    const opts = options(async (path, request) => {
      const params = new URL(String(path), "http://localhost").searchParams;
      const offset = Number(params.get("offset"));
      offsets.push(offset);
      expect(params.get("uploadId")).toBe(offset ? id : null);
      expect(request?.body).toBeInstanceOf(Blob);
      const body = request?.body as Blob;
      expect(body.size).toBe(Math.min(chunk, file.size - offset));
      if (offsets.length === 2) throw new Error("offline");
      return Response.json({ uploadId: id, offset: offset + body.size });
    });
    await expect(encodePromptAttachments([file], encode, opts)).rejects.toThrow("offline");
    const files = await encodePromptAttachments([file], encode, opts);
    expect(offsets).toEqual([0, chunk, chunk, chunk * 2]);
    expect(files).toEqual([{ name: file.name, mimeType: file.type, size: file.size, uploadId: id }]);
    expect(opts.progress).toHaveBeenLastCalledWith(file.size, file.size);
    expect(await encodePromptAttachments(promptAttachmentFiles(files!), encode)).toEqual(files);
    expect(encode).not.toHaveBeenCalled();
  });

  it("uploads multiple ordinary files when only their combined size exceeds the inline budget", async () => {
    const encode = vi.fn();
    const opts = options(async (path, request) => {
      const offset = Number(new URL(String(path), "http://localhost").searchParams.get("offset"));
      return Response.json({ uploadId: id, offset: offset + (request!.body as Blob).size });
    });
    const files = await encodePromptAttachments([recording(chunk), recording(chunk + 1)], encode, opts);
    expect(files?.map(file => file.size)).toEqual([chunk, chunk + 1]);
    expect(encode).not.toHaveBeenCalled();
  });

  it("checks count and the 1 GiB limit before reading any bytes", async () => {
    const http = vi.fn();
    const encode = vi.fn();
    await expect(encodePromptAttachments([recording(1), { name: "huge", size: MAX_PROMPT_FILE_BYTES + 1 } as File], encode, options(http))).rejects.toThrow("1 GB");
    await expect(encodePromptAttachments(Array(9).fill(recording(1)), encode, options(http))).rejects.toThrow("8 个文件");
    expect(http).not.toHaveBeenCalled();
    expect(encode).not.toHaveBeenCalled();
  });

  it("stops after cancellation and rejects invalid acknowledgements", async () => {
    const controller = new AbortController();
    const file = recording(chunk * 2 + 1);
    const opts = options(async () => Response.json({ uploadId: id, offset: chunk }), controller.signal);
    opts.progress.mockImplementation((sent) => { if (sent) controller.abort(); });
    await expect(encodePromptAttachments([file], vi.fn(), opts)).rejects.toMatchObject({ name: "AbortError" });
    const invalid = options(async () => Response.json({ uploadId: id, offset: 0 }));
    await expect(encodePromptAttachments([file], vi.fn(), invalid)).rejects.toThrow("上传进度异常");
  });
});
