import {
  MAX_PROMPT_ATTACHMENT_BYTES, MAX_PROMPT_ATTACHMENTS, MAX_PROMPT_FILE_BYTES, readPromptAttachments,
  validPromptAttachmentName, type PromptAttachment, type UploadedPromptFile,
} from "@agent/core/browser";

export type ComposerFile = File | UploadedPromptFile;

export interface PromptUploadOptions {
  signal: AbortSignal;
  upload(file: File, signal: AbortSignal, progress: (sent: number) => void): Promise<UploadedPromptFile>;
  progress(sent: number, total: number): void;
}

export async function encodePromptAttachments(
  files: readonly ComposerFile[], encode: (file: File) => Promise<string>, options?: PromptUploadOptions,
): Promise<PromptAttachment[] | undefined> {
  if (!files.length) return undefined;
  if (files.length > MAX_PROMPT_ATTACHMENTS) throw new Error(`每条消息最多发送 ${MAX_PROMPT_ATTACHMENTS} 个文件`);
  for (const file of files) {
    if (file.size > MAX_PROMPT_FILE_BYTES) throw new Error(`单个文件不能超过 1 GB（${file.name}）`);
    if (!validPromptAttachmentName(file.name)) throw new Error("消息包含无效的文件名");
  }
  const total = files.reduce((sum, file) => sum + ("uploadId" in file ? 0 : file.size), 0);
  const attachments: PromptAttachment[] = [];
  let sent = 0;
  for (const file of files) {
    options?.signal.throwIfAborted();
    if ("uploadId" in file) {
      attachments.push(file);
    } else if (total > MAX_PROMPT_ATTACHMENT_BYTES && file.size > 0) {
      if (!options) throw new Error("当前客户端不支持大文件上传");
      attachments.push(await options.upload(file, options.signal, bytes => options.progress(sent + bytes, total)));
      sent += file.size;
    } else {
      const url = await encode(file);
      attachments.push({ name: file.name, mimeType: file.type || "application/octet-stream", data: url.slice(url.indexOf(",") + 1) });
    }
  }
  return readPromptAttachments(attachments);
}

export function promptAttachmentFiles(attachments: readonly PromptAttachment[]): ComposerFile[] {
  return attachments.map(attachment => attachment.uploadId !== undefined ? attachment : new File(
    [Uint8Array.from(atob(attachment.data), character => character.charCodeAt(0))],
    attachment.name, { type: attachment.mimeType },
  ));
}
