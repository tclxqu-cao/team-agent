import { MAX_PROMPT_FILE_BYTES, PROMPT_UPLOAD_CHUNK_BYTES, validPromptUploadId, type UploadedPromptFile } from "@agent/core/browser";
import { ApiError, type HttpClient } from "./http-client";

interface Receipt { uploadId: string; offset: number }

/** One in-flight slice, even on mobile. Retrying the same File resumes at the last acknowledgement. */
export class PromptUploader {
  private readonly receipts = new WeakMap<File, Receipt>();

  constructor(private readonly http: HttpClient) {}

  async upload(file: File, signal: AbortSignal, progress: (sent: number) => void): Promise<UploadedPromptFile> {
    if (file.size > MAX_PROMPT_FILE_BYTES) throw new Error("单个文件不能超过 1 GB");
    let receipt = this.receipts.get(file);
    progress(receipt?.offset ?? 0);
    while (!receipt || receipt.offset < file.size) {
      signal.throwIfAborted();
      const offset = receipt?.offset ?? 0;
      const end = Math.min(file.size, offset + PROMPT_UPLOAD_CHUNK_BYTES);
      const params = new URLSearchParams({ size: String(file.size), offset: String(offset) });
      if (receipt) params.set("uploadId", receipt.uploadId);
      const chunk = file.slice(offset, end);
      let next: Receipt;
      try {
        next = await this.http.postBinary<Receipt>(`/api/agent/attachments?${params}`, chunk, { signal, timeoutMs: 120_000 });
      } catch (error) {
        if (error instanceof ApiError && error.status === 400) this.receipts.delete(file);
        throw error;
      }
      if (!validPromptUploadId(next?.uploadId) || (receipt && next.uploadId !== receipt.uploadId) || next.offset !== end) {
        this.receipts.delete(file);
        throw new Error("文件上传进度异常，请重试");
      }
      this.receipts.set(file, next);
      receipt = next;
      progress(next.offset);
    }
    return { name: file.name, mimeType: file.type || "application/octet-stream", uploadId: receipt.uploadId, size: file.size };
  }
}
