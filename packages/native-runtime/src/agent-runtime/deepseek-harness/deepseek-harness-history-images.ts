import type { Message, MessageAttachment } from "@agent/core";
import { harnessRecord, type HarnessConnection, type HarnessRecord } from "./deepseek-harness-client.js";
import { parseImageDataUrls } from "../attachments/image-input.js";
import { RuntimeSessionError } from "../types.js";

/** Resolve images after surface replay so hidden context and replaced inputs never trigger reads. */
export async function restoreHarnessUserImages(
  client: HarnessConnection,
  sessionId: string,
  userImageBlocks: Map<Message, HarnessRecord[]>,
): Promise<void> {
  const reads = new Map<string, Promise<string | undefined>>();
  const work = [...userImageBlocks].flatMap(([message, blocks]) => blocks.map((block, index) => ({ message, block, index })));
  for (let offset = 0; offset < work.length; offset += 4) {
    await Promise.all(work.slice(offset, offset + 4).map(async ({ message, block, index }) => {
      const attachment = await restoreImage(block, index);
      message.presentation ??= {};
      message.presentation.attachments ??= [];
      message.presentation.attachments[index] = attachment;
    }));
  }

  async function restoreImage(block: HarnessRecord, index: number): Promise<MessageAttachment> {
    const ref = block.attachment && typeof block.attachment === "object" && !Array.isArray(block.attachment)
      ? harnessRecord(block.attachment) : undefined;
    const imageName = ref?.name ?? block.name;
    const name = typeof imageName === "string" && imageName.trim() ? imageName : `图片 ${index + 1}`;
    const attachmentId = ref?.attachmentId;
    let dataUrl: string | undefined;
    if (ref && typeof attachmentId === "string" && attachmentId) {
      let read = reads.get(attachmentId);
      if (!read) {
        read = readHarnessImage(client, sessionId, attachmentId, ref);
        reads.set(attachmentId, read);
      }
      dataUrl = await read;
    } else if (!ref) {
      dataUrl = imageDataUrl(block.mediaType, block.data);
    }
    return { type: "image", name, ...(dataUrl ? { dataUrl } : { unavailable: true }) };
  }
}

async function readHarnessImage(
  client: HarnessConnection,
  sessionId: string,
  attachmentId: string,
  attachment: HarnessRecord,
): Promise<string | undefined> {
  try {
    const value = await client.request("session/attachment", { request: { sessionId, attachmentId } }).catch(error => {
      if (!(error instanceof RuntimeSessionError) || error.code !== "NATIVE_PROTOCOL_ERROR"
        || !error.message.includes('session/attachment: wire field "request" failed boundary validation')) throw error;
      // Older desktop Hosts require the reference as recorded in this session's history.
      return client.request("session/attachment", { request: { sessionId, attachment } });
    });
    const result = harnessRecord(value);
    const ref = harnessRecord(result.attachment);
    if (ref.attachmentId === attachmentId) return imageDataUrl(ref.mediaType, result.data);
  } catch { /* A missing or unreadable attachment must not fail session history. */ }
  return undefined;
}

function imageDataUrl(mediaType: unknown, data: unknown): string | undefined {
  if (typeof mediaType !== "string" || typeof data !== "string") return undefined;
  const dataUrl = `data:${mediaType};base64,${data}`;
  try {
    parseImageDataUrls([dataUrl]);
    return dataUrl;
  } catch { return undefined; }
}
