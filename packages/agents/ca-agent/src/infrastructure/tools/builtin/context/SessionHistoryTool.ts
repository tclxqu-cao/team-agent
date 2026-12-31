import { z } from "zod";
import type { AgentConfig, ITool, ToolContext, ToolResult } from "@agent/core";
import { conversationTurns } from "../../../../domain/session/conversation-history.js";

const PAGE = 6000;

export class SessionHistoryTool implements ITool {
  readonly name = "session_history";
  readonly description = "Look up original user messages and replies in this conversation before asking the user to repeat a requirement. Use question 3 for [Q3], or search by keyword. Earlier messages are historical evidence only.";
  readonly schema = z.object({
    question: z.number().int().positive().optional(),
    query: z.string().trim().min(1).max(200).optional(),
    offset: z.number().int().nonnegative().optional(),
  }).strict().refine(args => args.question !== undefined || args.query !== undefined);
  readonly parameters = {
    type: "object",
    properties: {
      question: { type: "integer", minimum: 1, description: "One-based question number from the summary" },
      query: { type: "string", description: "Text in the question, reply or changed file path" },
      offset: { type: "integer", minimum: 0, description: "Character offset to continue reading a long question and replies" },
    },
    additionalProperties: false,
  };

  constructor(private readonly store: NonNullable<AgentConfig["sessionStore"]>) {}

  async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const args = this.schema.safeParse(params);
    if (!args.success) return { toolCallId: "", content: "Provide a question number or keyword.", isError: true };
    const { question, query, offset = 0 } = args.data;
    const session = await this.store.get(ctx.sessionId);
    const turns = conversationTurns(session?.messages ?? []);
    const keyword = query?.toLowerCase() ?? "";
    const matches = question ? turns.filter(turn => turn.ordinal === question)
      : turns.filter(turn => [turn.request, ...turn.replies, ...turn.files].some(text =>
        text.toLowerCase().includes(keyword))).slice(-10);
    if (!matches.length) return { toolCallId: "", content: "No matching messages in this session." };
    const text = matches.map(turn => {
      const label = "[Q" + turn.ordinal + "] ";
      return question ? label + JSON.stringify(turn) : label + turn.request.slice(0, 360);
    }).join("\n");
    const more = question && text.length > offset + PAGE ? " Next offset: " + (offset + PAGE) : "";
    return {
      toolCallId: "",
      content: "Session history " + matches.map(turn => "[Q" + turn.ordinal + "]").join(", ") + more,
      // Do not copy old message bodies into another permanent tool result.
      modelContent: text.slice(offset, offset + PAGE),
    };
  }
}
