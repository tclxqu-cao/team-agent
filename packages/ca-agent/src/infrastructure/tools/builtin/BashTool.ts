import { z } from "zod";
import type { ITool, ToolContext, ToolResult } from '@agent/core';
import { exec } from "node:child_process";

export class BashTool implements ITool {
  readonly name = "bash";
  readonly description = "Execute a bash command in the working directory. For file searches that may return no matches, prefer the grep or glob tool.";
  readonly schema = z.object({
    command: z.string().describe("The bash command to execute"),
    timeout: z.number().optional().default(120000).describe("Timeout in milliseconds"),
  });
  readonly parameters = {
    type: "object",
    properties: {
      command: { type: "string", description: "The bash command to execute" },
      timeout: { type: "number", description: "Timeout in milliseconds (default 120000)" },
    },
    required: ["command"],
  };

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

    return new Promise<ToolResult>((resolve) => {
      exec(
        parsed.data.command,
        {
          cwd: ctx.workingDirectory,
          timeout: parsed.data.timeout,
          encoding: "utf-8" as BufferEncoding,
          maxBuffer: 10 * 1024 * 1024, // 10MB
        },
        (error, stdout, stderr) => {
          if (error) {
            const reason = typeof error.code === "number"
              ? `Command exited with status ${error.code}`
              : error.killed
                ? `Command timed out after ${parsed.data.timeout} ms`
                : error.signal
                  ? `Command terminated by ${error.signal}`
                  : error.message;
            const output = [reason];
            if (stdout) output.push(`stdout:\n${stdout}`);
            if (stderr) output.push(`stderr:\n${stderr}`);
            if (!stdout && !stderr && reason !== error.message) output.push(error.message.trimEnd());
            resolve({
              toolCallId: "",
              content: output.join("\n"),
              isError: true,
            });
          } else {
            resolve({ toolCallId: "", content: stdout || "(no output)" });
          }
        },
      );
    });
  }
}
