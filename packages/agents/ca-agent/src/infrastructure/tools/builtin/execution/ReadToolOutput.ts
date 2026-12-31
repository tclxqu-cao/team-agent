import { z } from "zod";
import type { ITool, ToolContext, ToolResult } from "@agent/core";
import type { ToolOutputStore } from "../../../persistence/tool-output.js";

export class ReadToolOutput implements ITool {
  readonly name = "read_tool_output";
  readonly description = "Read retained output from this session in bounded pages. Use the output ID provided by a truncated tool result.";
  readonly schema = z.object({
    output_id: z.string(),
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  });
  readonly parameters = {
    type: "object",
    properties: {
      output_id: { type: "string", description: "ID provided by a truncated tool result" },
      offset: { type: "integer", minimum: 0, description: "Byte offset, starting at 0. Use the returned nextOffset to continue." },
    },
    required: ["output_id"],
  };

  constructor(private readonly outputs: ToolOutputStore) {}

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const parsed = this.schema.safeParse(args);
    if (!parsed.success) return { toolCallId: "", content: "Invalid tool output page request", isError: true };
    const { output_id, offset = 0 } = parsed.data;
    try {
      const { content, nextOffset } = await this.outputs.read(ctx.sessionId, output_id, offset);
      if (nextOffset === undefined) return { toolCallId: "", content };
      return {
        toolCallId: "",
        content: content + `\n[More tool output. Continue with offset=${nextOffset}.]`,
        metadata: { nextOffset },
      };
    } catch {
      return { toolCallId: "", content: "Tool output is unavailable in this session", isError: true };
    }
  }
}
