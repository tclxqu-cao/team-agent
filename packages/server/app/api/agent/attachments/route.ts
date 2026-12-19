import { InvalidPromptAttachmentError, MAX_PROMPT_FILE_BYTES, PROMPT_UPLOAD_CHUNK_BYTES } from "@agent/core";
import { appendPromptUpload } from "@agent/native-runtime";

// Bound the read even when a proxy streams without Content-Length.
async function readChunk(request: Request, length: number) {
  const reader = request.body?.getReader();
  if (!reader) throw new InvalidPromptAttachmentError("缺少附件内容");
  const bytes = new Uint8Array(length);
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > length) {
        await reader.cancel();
        throw new InvalidPromptAttachmentError("附件分片超出声明长度");
      }
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally { reader.releaseLock(); }
  if (offset !== length) throw new InvalidPromptAttachmentError("附件分片不完整");
  return bytes;
}

export async function POST(request: Request) {
  const device = request.headers.get("x-agentroam-device-id");
  if (!device) return Response.json({ error: "请先连接设备" }, { status: 401 });
  const params = new URL(request.url).searchParams;
  const size = Number(params.get("size"));
  const offset = Number(params.get("offset") ?? NaN);
  if (size > MAX_PROMPT_FILE_BYTES) return Response.json({ error: "单个文件不能超过 1 GB" }, { status: 413 });
  const length = Math.min(PROMPT_UPLOAD_CHUNK_BYTES, size - offset);
  if (!Number.isSafeInteger(size) || !Number.isSafeInteger(offset) || offset < 0 || length <= 0
    || (request.headers.has("content-length") && Number(request.headers.get("content-length")) !== length)) {
    return Response.json({ error: "附件分片大小或位置无效" }, { status: 400 });
  }
  try {
    const chunk = await readChunk(request, length);
    return Response.json(await appendPromptUpload(device, params.get("uploadId"), size, offset, chunk));
  } catch (error) {
    if (error instanceof InvalidPromptAttachmentError) return Response.json({ error: error.message }, { status: 400 });
    return Response.json({ error: "附件上传失败，请检查连接和电脑可用空间" }, { status: 500 });
  }
}
