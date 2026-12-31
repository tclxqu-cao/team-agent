import { z } from "zod";
import type { ITool, ToolContext, ToolResult } from '@agent/core';
import { resolve } from "node:path";
import { readTextPage, TEXT_PAGE_LINES } from "../../../filesystem/text-page.js";

export class ReadFileTool implements ITool {
  readonly name = "read_file";
  readonly description = "Read a bounded page of text. Use a 1-based line offset and a limit, or the returned nextOffset to continue. Use grep to locate text in very long lines.";
  readonly schema = z.object({
    file_path: z.string().describe("The absolute path to the file to read"),
    offset: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional().describe("1-based line number to start reading from"),
    limit: z.number().int().min(1).optional().describe("Maximum number of lines to read, capped at 2,000"),
  });
  readonly parameters = this.schemaToParams();

  async execute(
    params: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const parsed = this.schema.safeParse(params);
    if (!parsed.success) {
      return {
        toolCallId: "",
        content: `Invalid parameters: ${parsed.error.message}`,
        isError: true,
      };
    }

    try {
      const filePath = resolve(ctx.workingDirectory, parsed.data.file_path);
      const { content, nextOffset } = await readTextPage(filePath, parsed.data.offset ?? 1,
        Math.min(parsed.data.limit ?? TEXT_PAGE_LINES, 2_000), ctx.signal);
      return { toolCallId: "", content, ...(nextOffset === undefined ? {} : { metadata: { nextOffset } }) };
    } catch (err) {
      return {
        toolCallId: "",
        content: err instanceof Error ? err.message : "Failed to read file",
        isError: true,
      };
    }
  }

  private schemaToParams(): Record<string, unknown> {
    return {
      type: "object",
      properties: {
        file_path: { type: "string", description: "The absolute path to the file to read" },
        offset: { type: "integer", minimum: 1, description: "1-based starting line, defaults to 1" },
        limit: { type: "integer", minimum: 1, description: "Maximum lines to read, defaults to 200 and is capped at 2,000" },
      },
      required: ["file_path"],
    };
  }
}
