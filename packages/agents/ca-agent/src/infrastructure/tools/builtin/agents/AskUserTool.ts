import { z } from "zod";
import type { ITool, ToolContext, ToolResult } from '@agent/core';

import type { AskUserCallback } from "../../../../domain/run/user-question.js";
export type { AskUserCallback, AskUserField, AskUserRequest, AskUserResponse } from "../../../../domain/run/user-question.js";

export class AskUserTool implements ITool {
  readonly name = "ask_user";
  readonly description =
    "Ask the user a question and wait for their response. " +
    "Use this when you need clarification, user preferences, or a decision before proceeding. " +
    "Provide clear options when possible so the user can quickly select. " +
    "Use fields when collecting structured values such as model IDs, API keys, or base URLs. " +
    "The tool blocks until the user answers.";
  readonly schema = z.object({
    question: z.string().min(1).describe("The question to ask the user"),
    options: z.array(
      z.object({
        label: z.string().describe("Short display label for this option"),
        description: z.string().describe("Explanation of what this option means or implies"),
      }),
    ).optional().describe("2-4 selectable options. If omitted, the user types a free-text answer."),
    fields: z.array(
      z.object({
        name: z.string().min(1).describe("Stable field name returned with the answer"),
        label: z.string().min(1).describe("Display label for the input"),
        description: z.string().optional().describe("Help text shown below the input"),
        type: z.enum(["text", "secret"]).optional().describe("Input type (default: text)"),
      }),
    ).optional().describe("Editable form fields for collecting structured values such as model ID, API key, or base URL."),
    multiSelect: z.boolean().optional().describe("Allow selecting multiple options (default: false)"),
  });
  readonly parameters = {
    type: "object",
    properties: {
      question: { type: "string", description: "The question to ask the user" },
      options: {
        type: "array",
        description: "2-4 selectable options",
        items: {
          type: "object",
          properties: {
            label: { type: "string", description: "Short display label" },
            description: { type: "string", description: "What this option means" },
          },
          required: ["label", "description"],
        },
      },
      fields: {
        type: "array",
        description: "Editable form fields for structured values",
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "Stable field name" },
            label: { type: "string", description: "Display label" },
            description: { type: "string", description: "Help text" },
            type: { type: "string", enum: ["text", "secret"], description: "Input type" },
          },
          required: ["name", "label"],
        },
      },
      multiSelect: {
        type: "boolean",
        description: "Allow selecting multiple options (default: false)",
      },
    },
    required: ["question"],
  };

  constructor(
    private readonly askFn: AskUserCallback,
  ) {}

  argumentHint(params: Record<string, unknown>): string {
    if (this.schema.shape.options.safeParse(params.options).success) return "";
    return "Send options as an array of objects with string label and description fields. Do not encode the array as a string. Omit options for a free-text answer.";
  }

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
      const response = await this.askFn({
        question: parsed.data.question,
        options: parsed.data.options,
        fields: parsed.data.fields,
        multiSelect: parsed.data.multiSelect,
        toolCallId: "", // will be set by the executor
      });

      return {
        toolCallId: "",
        content: `User answered: ${response.answer}`,
      };
    } catch (err) {
      return {
        toolCallId: "",
        content: err instanceof Error ? err.message : "Failed to get user response",
        isError: true,
      };
    }
  }
}
