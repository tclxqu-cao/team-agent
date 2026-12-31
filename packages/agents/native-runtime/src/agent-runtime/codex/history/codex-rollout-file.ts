import { createReadStream } from "node:fs";
import { pipeline } from "node:stream";
import { createZstdDecompress } from "node:zlib";
import type { Message } from "@agent/core";
import { sessionUserText } from "@agent/core/browser";

export function isCompressedCodexRollout(path: string): boolean {
  return path.endsWith(".jsonl.zst");
}

export function isCodexRolloutFile(path: string): boolean {
  return path.endsWith(".jsonl") || isCompressedCodexRollout(path);
}

export function openCodexRollout(path: string, end?: number) {
  const source = createReadStream(path, { end, highWaterMark: 64 * 1024 });
  if (!isCompressedCodexRollout(path)) return source;
  // The decoder conveys pipeline errors to the async iterator. Abandoning that
  // iterator also closes the upstream file, including bounded metadata reads.
  return pipeline(source, createZstdDecompress(), () => undefined);
}

interface RolloutMessage {
  id?: string;
  type?: string;
  role?: string;
  phase?: string;
  name?: string;
  message?: unknown;
  content?: unknown;
  item?: RolloutMessage;
}

function messageText(value: unknown, limit: number): string {
  if (typeof value === "string") return value.slice(0, limit);
  if (!Array.isArray(value)) return "";
  let text = "";
  for (const part of value) {
    if (!part || !["text", "input_text", "output_text"].includes(part.type) || typeof part.text !== "string") continue;
    text += (text ? "\n" : "") + part.text.slice(0, limit - text.length);
    if (text.length >= limit) break;
  }
  return text.slice(0, limit);
}

/** Raw user response items may contain injected instructions. Read confirmed prompts. */
export function codexRolloutDialog(row: { type?: string; payload?: RolloutMessage }, limit = 128 * 1024) {
  const item = row.payload;
  if (row.type === "event_msg" && item?.type === "user_message" && typeof item.message === "string") {
    return { role: "user" as const, text: item.message.slice(0, limit), name: item.name };
  }
  if (row.type === "event_msg" && item?.type === "item_completed"
    && (item.item?.type === "UserMessage" || item.item?.type === "userMessage")) {
    const message = item.item;
    return { id: message.id, role: "user" as const, text: sessionUserText(messageText(message.content, limit)), name: message.name };
  }
  if (row.type === "response_item" && item?.type === "message" && item.role === "assistant"
    && (!item.phase || item.phase === "final_answer")) {
    return { id: item.id, role: "assistant" as const, text: messageText(item.content, limit), name: item.name };
  }
  return null;
}

export async function readCompressedCodexDialog(path: string): Promise<Message[]> {
  const maxRecordBytes = 2 * 1024 * 1024;
  const messages: Message[] = [];
  let tail = Buffer.alloc(0);
  let skipLine = false;
  const readLine = (line: Buffer) => {
    let row: Parameters<typeof codexRolloutDialog>[0];
    try { row = JSON.parse(line.toString("utf8")); }
    catch { return; }
    const message = row && codexRolloutDialog(row);
    if (message?.text.trim() && message.name !== "__goal__"
      && message.name !== "__interrupt__" && message.name !== "__compaction_checkpoint__") {
      messages.push({ role: message.role, content: message.text });
    }
  };
  for await (const chunk of openCodexRollout(path)) {
    const bytes: Buffer = chunk;
    let start = 0;
    for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
      const part = bytes.subarray(start, end);
      if (!skipLine && tail.length + part.length <= maxRecordBytes) {
        readLine(tail.length ? Buffer.concat([tail, part]) : part);
      }
      tail = Buffer.alloc(0);
      skipLine = false;
      start = end + 1;
    }
    if (skipLine || tail.length + bytes.length - start > maxRecordBytes) {
      tail = Buffer.alloc(0);
      skipLine = true;
    } else if (start < bytes.length) {
      tail = Buffer.concat([tail, bytes.subarray(start)]);
    }
  }
  if (tail.length && !skipLine) readLine(tail);
  return messages;
}
