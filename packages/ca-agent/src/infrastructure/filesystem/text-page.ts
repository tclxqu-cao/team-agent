import { createReadStream } from "node:fs";

export const TEXT_PAGE_LINES = 200;
export const TEXT_PAGE_BYTES = 32 * 1024;
const LINE_PREVIEW_CHARACTERS = 2_000;
const LINE_TRUNCATED = " …[line truncated]";

async function* readLinePreviews(path: string, signal?: AbortSignal): AsyncGenerator<string> {
  const stream = createReadStream(path, { encoding: "utf8", signal });
  let line = "";
  let truncated = false;
  try {
    for await (const chunk of stream as AsyncIterable<string>) {
      if (chunk.includes("\0")) {
        throw new Error("File contains binary data or non-UTF-8 text (NUL bytes). read_file expects UTF-8 text.");
      }
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf("\n", start);
        const end = newline < 0 ? chunk.length : newline;
        const remaining = LINE_PREVIEW_CHARACTERS - line.length;
        line += chunk.slice(start, Math.min(end, start + remaining));
        truncated ||= end - start > remaining;
        if (newline < 0) break;
        yield truncated ? line + LINE_TRUNCATED : line;
        line = "";
        truncated = false;
        start = newline + 1;
      }
    }
    yield truncated ? line + LINE_TRUNCATED : line;
  } finally {
    stream.destroy();
  }
}

export async function readTextPage(path: string, offset: number, limit: number, signal?: AbortSignal) {
  const lines: string[] = [];
  let bytes = 0;
  let lineNumber = 0;
  for await (const line of readLinePreviews(path, signal)) {
    if (++lineNumber < offset) continue;
    const size = Buffer.byteLength(line) + (lines.length ? 1 : 0);
    if (lines.length >= limit || bytes + size > TEXT_PAGE_BYTES - 128) {
      return {
        content: lines.join("\n") + `\n[More content. Continue with offset=${lineNumber}.]`,
        nextOffset: lineNumber,
      };
    }
    lines.push(line);
    bytes += size;
  }
  return { content: lines.join("\n") };
}
