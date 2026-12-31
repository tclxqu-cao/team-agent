import type { MessageAttachment } from "@agent/core";
import type { ChatMessage } from "../../stores/agentStore";
import { extractMemoryCitations } from "../messages/memory-citations";

export function appendMessageQuote(draft: string, text: string) {
  if (!text.trim()) return draft;
  const quote = text.replace(/\r\n?/g, "\n").trimEnd().split("\n").map(line => line ? `> ${line}` : ">").join("\n");
  const separator = !draft || draft.endsWith("\n\n") ? "" : draft.endsWith("\n") ? "\n" : "\n\n";
  return draft + separator + quote + "\n\n";
}

export function wholeMessageQuote(message: Pick<ChatMessage, "role" | "images" | "presentation" | "fileAttachmentNames">, body: string) {
  const user = message.role === "user";
  const images: MessageAttachment[] = user && message.images?.length
    ? message.images.map((dataUrl, index) => ({ type: "image", name: `图片 ${index + 1}`, dataUrl }))
    : message.presentation?.attachments ?? [];
  const text = user ? body : extractMemoryCitations(body).text;
  const lines = [text, ...(message.fileAttachmentNames ?? []).map(name => `[文件：${name}]`)];
  if (images.length) lines.push(images.length === 1 ? "[图片]" : `[${images.length} 张图片]`);
  return { text: lines.filter(Boolean).join("\n"), images };
}

export async function readQuoteImages(images: readonly MessageAttachment[], load: (id: string) => Promise<string>) {
  const results = await Promise.all(images.map(async image => {
    if (image.unavailable) return;
    const data = image.imageId ? await load(image.imageId).catch(() => image.dataUrl) : image.dataUrl;
    return data && /^data:image\/(?:jpeg|png|gif|webp);base64,/i.test(data) ? data : undefined;
  }));
  const available = results.filter((data): data is string => Boolean(data));
  return { available, missing: results.length - available.length };
}
