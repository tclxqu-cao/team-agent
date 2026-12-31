import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolResult } from "@agent/core";
import { TEXT_PAGE_BYTES } from "../filesystem/text-page.js";

const OUTPUT_ID = /^[a-f0-9-]{36}$/;

function utf8Boundary(bytes: Buffer, end: number): number {
  while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
  return end;
}

export class ToolOutputStore {
  constructor(private readonly root = join(process.env.CA_AGENT_DATA_DIR || join(homedir(), ".ca-agent"), "tool-output")) {}

  private sessionDirectory(sessionId: string) {
    return join(this.root, createHash("sha256").update(sessionId).digest("hex"));
  }

  async limit(sessionId: string, result: ToolResult): Promise<ToolResult> {
    if (Buffer.byteLength(result.content) <= TEXT_PAGE_BYTES) return result;

    const bytes = Buffer.from(result.content);
    const id = randomUUID();
    const directory = this.sessionDirectory(sessionId);
    let outputId: string | undefined;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(join(directory, id), bytes, { flag: "wx", mode: 0o600 });
      outputId = id;
    } catch {
      // A storage error must not hide the tool's available result.
    }
    const end = utf8Boundary(bytes, TEXT_PAGE_BYTES - 256);
    const notice = outputId
      ? `[Tool output truncated from ${bytes.length} bytes. Use read_tool_output with output_id="${outputId}" and offset=${end} to continue.]\n`
      : `[Tool output truncated from ${bytes.length} bytes. Full output could not be retained.]\n`;
    return {
      ...result,
      content: notice + bytes.subarray(0, end).toString("utf8"),
      metadata: { ...result.metadata, truncated: true, originalBytes: bytes.length,
        ...(outputId && { outputId, nextOffset: end }) },
    };
  }

  async read(sessionId: string, id: string, offset: number) {
    if (!OUTPUT_ID.test(id)) throw new Error("Invalid tool output ID");
    const file = await open(join(this.sessionDirectory(sessionId), id),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new Error("Tool output is unavailable");
      if (offset >= stat.size) return { content: "" };
      const bytes = Buffer.allocUnsafe(TEXT_PAGE_BYTES - 127);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
      const page = bytes.subarray(0, bytesRead);
      const continued = offset + bytesRead < stat.size;
      const end = continued ? utf8Boundary(page, page.length - 1) : page.length;
      let start = 0;
      while (start < end && (page[start] & 0xc0) === 0x80) start++;
      const nextOffset = continued ? offset + end : undefined;
      return {
        content: page.subarray(start, end).toString("utf8"),
        nextOffset,
      };
    } finally {
      await file.close();
    }
  }
}
