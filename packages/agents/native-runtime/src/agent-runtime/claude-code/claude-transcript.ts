import { open, readFile, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { type SessionMessage } from "@anthropic-ai/claude-agent-sdk";

export const TRANSCRIPT_CWD_SCAN_LIMIT = 2 * 1024 * 1024;
export const TRANSCRIPT_SCAN_CHUNK_SIZE = 64 * 1024;

/** Cheap cache validator: appends change mtime and size, so staleness is impossible. */
export async function transcriptStamp(path: string): Promise<string> {
  const entry = await stat(path);
  return `${entry.mtimeMs}:${entry.size}`;
}

export function cwdFromTranscriptLine(line: string): string {
  if (!line.trim()) return "";
  try {
    const record = JSON.parse(line) as { cwd?: unknown };
    return typeof record.cwd === "string" ? record.cwd.trim() : "";
  } catch {
    return "";
  }
}

/**
 * Mirrors the SDK's transcript filter (user/assistant entries only, dropping
 * meta, sidechain and team records), so paged history matches the full read.
 */
export function parseTranscriptEntries(text: string): SessionMessage[] {
  const entries: SessionMessage[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (
      (record.type !== "user" && record.type !== "assistant")
      || record.isMeta
      || record.isSidechain
      || record.teamName
    ) continue;
    entries.push({ type: record.type, message: record.message, uuid: record.type === "user" ? record.uuid : undefined } as unknown as SessionMessage);
  }
  return entries;
}

/**
 * Decodes the byte range [start, end) appended to a transcript, carrying an
 * incomplete trailing line over to the next read. Boundaries always sit right
 * after a newline, so multi-byte characters never straddle a chunk.
 */
export async function readTranscriptChunk(
  path: string,
  start: number,
  end: number,
  carry: string,
): Promise<{ text: string; consumed: number; tail: string }> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, end - start));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const decoder = new StringDecoder("utf8");
    const text = carry + decoder.write(buffer.subarray(0, bytesRead));
    const lastNewline = text.lastIndexOf("\n");
    if (lastNewline < 0) return { text: "", consumed: start, tail: text };
    const complete = text.slice(0, lastNewline + 1);
    return {
      text: complete,
      consumed: start + Buffer.byteLength(complete, "utf8"),
      tail: text.slice(lastNewline + 1),
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readWholeTranscript(path: string): Promise<{ text: string; consumed: number; tail: string }> {
  const text = await readFile(path, "utf8");
  const lastNewline = text.lastIndexOf("\n");
  if (lastNewline < 0) return { text: "", consumed: 0, tail: text };
  const complete = text.slice(0, lastNewline + 1);
  return {
    text: complete,
    consumed: Buffer.byteLength(complete, "utf8"),
    tail: text.slice(lastNewline + 1),
  };
}
