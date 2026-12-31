import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  InvalidPromptAttachmentError, MAX_PROMPT_FILE_BYTES, PROMPT_UPLOAD_CHUNK_BYTES, validPromptUploadId,
  type PromptAttachment, type UploadedPromptFile,
} from "@agent/core";
import { resolveNativeRuntimeDirectory } from "../broker/runtime-directory.js";

const root = () => join(resolveNativeRuntimeDirectory(), "prompt-uploads");
const invalid = () => new InvalidPromptAttachmentError("附件未上传完成或已失效，请重新选择文件");

function directory(id: string) {
  if (!validPromptUploadId(id)) throw invalid();
  return join(root(), id);
}

// The gateway owns upload spools. Accepted turns get their own files, so sweeping
// a stale spool cannot remove an agent's working copy.
const day = 86_400_000;
export async function prunePromptUploads(now = Date.now()) {
  const base = root();
  for (const entry of await readdir(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !validPromptUploadId(entry.name)) continue;
    const dir = join(base, entry.name);
    const info = await lstat(join(dir, "ready")).catch(() => null);
    const last = info ?? await lstat(dir).catch(() => null);
    if (last && now - last.mtimeMs > (info ? 7 : 1) * day) await rm(dir, { recursive: true, force: true });
  }
}

async function checkOwner(dir: string, device: string, size: number) {
  const metadata = await readFile(join(dir, "owner"), "utf8").catch(() => null);
  if (!device || metadata !== JSON.stringify({ device, size })) throw invalid();
}

export async function appendPromptUpload(
  device: string, id: string | null, size: number, offset: number, bytes: Uint8Array,
) {
  if (!device || !Number.isSafeInteger(size) || size < 1 || size > MAX_PROMPT_FILE_BYTES
    || !Number.isSafeInteger(offset) || offset < 0 || offset >= size || offset % PROMPT_UPLOAD_CHUNK_BYTES
    || (!id && offset !== 0) || bytes.length !== Math.min(size - offset, PROMPT_UPLOAD_CHUNK_BYTES)) {
    throw new InvalidPromptAttachmentError("附件分片大小或位置无效");
  }
  const uploadId = id ?? randomBytes(16).toString("hex");
  const dir = directory(uploadId);
  if (id === null) {
    await mkdir(root(), { recursive: true, mode: 0o700 });
    await prunePromptUploads().catch(() => {});
    await mkdir(dir, { mode: 0o700 });
    await writeFile(join(dir, "owner"), JSON.stringify({ device, size }), { mode: 0o600, flag: "wx" });
    await writeFile(join(dir, "partial"), "", { mode: 0o600, flag: "wx" });
  } else {
    await checkOwner(dir, device, size);
  }
  const lock = join(dir, "writing");
  await mkdir(lock).catch(() => { throw new InvalidPromptAttachmentError("附件分片正在写入，请重试"); });
  try {
    const next = offset + bytes.length;
    const partial = join(dir, "partial");
    const ready = join(dir, "ready");
    const complete = await lstat(ready).catch(() => null);
    const handle = await open(complete ? ready : partial, complete ? "r" : "r+");
    try {
      const current = (await handle.stat()).size;
      // Acknowledgement lost on mobile: only accept an exact replay of the last chunk.
      if (current === next) {
        const previous = Buffer.alloc(bytes.length);
        const read = await handle.read(previous, 0, bytes.length, offset);
        if (read.bytesRead !== bytes.length || !previous.equals(bytes)) throw invalid();
      } else {
        if (complete || current !== offset) throw invalid();
        try {
          let written = 0;
          while (written < bytes.length) {
            const result = await handle.write(bytes, written, bytes.length - written, offset + written);
            if (!result.bytesWritten) throw new Error("附件写入失败");
            written += result.bytesWritten;
          }
        } catch (error) {
          await handle.truncate(offset);
          throw error;
        }
      }
    } finally { await handle.close(); }
    if (!complete && next === size) await rename(partial, ready);
    return { uploadId, offset: next };
  } finally { await rm(lock, { recursive: true, force: true }); }
}

async function readyPath(file: UploadedPromptFile) {
  const path = join(directory(file.uploadId), "ready");
  const info = await lstat(path).catch(() => null);
  if (!info?.isFile() || info.size !== file.size) throw invalid();
  return path;
}

/** Check authority before admitting a run or queue entry. The broker never needs the device credential. */
export async function authorizePromptUploads(device: string | null, files?: readonly PromptAttachment[]) {
  for (const file of files ?? []) {
    if (file.uploadId === undefined) continue;
    await checkOwner(directory(file.uploadId), device ?? "", file.size);
    const path = await readyPath(file);
    const now = new Date();
    await utimes(path, now, now);
  }
}

export async function materializePromptFile(file: PromptAttachment, destination: string) {
  if (file.uploadId === undefined) {
    await writeFile(destination, Buffer.from(file.data, "base64"), { mode: 0o600, flag: "wx" });
  } else {
    // Reflink when supported. Isolate edits made by different agents sharing one upload.
    await copyFile(await readyPath(file), destination, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  }
}
