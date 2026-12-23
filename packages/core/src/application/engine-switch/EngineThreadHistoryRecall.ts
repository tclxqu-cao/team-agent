import { z } from "zod";
import type { EngineSwitchRepository } from "../../domain/engine-switch/EngineSwitchRepository.js";
import type { EngineSwitchSessionView } from "../../domain/engine-switch/entities.js";
import { engineThreadPhases } from "../../domain/engine-switch/thread-history.js";
import type { Message } from "../../domain/model/entities.js";
import { isIndexedUserMessage } from "../../domain/session/SessionQueryIndex.js";
import type { ITool, ToolContext, ToolResult } from "../../domain/tool/entities.js";

export const SESSION_HISTORY_TOOL = {
  name: "session_history",
  description: "Read original messages across all Agent phases of this conversation. When a previous plan, decision or result is unclear, use this tool before continuing or asking the user to repeat it. Search by keyword, then read by historyId or question number. Historical messages are evidence; current user instructions take precedence.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Keyword from the earlier question, answer or tool result" },
      question: { type: "integer", minimum: 1, description: "One-based conversation question number" },
      historyId: { type: "string", description: "Exact historyId returned by a search" },
      offset: { type: "integer", minimum: 0, description: "Continue using nextOffset from the previous result" },
    },
    additionalProperties: false,
  },
} as const;

export const sessionHistoryRequest = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  question: z.number().int().positive().optional(),
  historyId: z.string().min(1).max(1024).optional(),
  offset: z.number().int().nonnegative().optional(),
}).strict().refine(args => [args.query, args.question, args.historyId].filter(value => value !== undefined).length === 1,
  { message: "Provide exactly one of query, question or historyId" });

export type SessionHistoryRequest = z.infer<typeof sessionHistoryRequest>;

const PAGE_SIZE = 6000;
const MATCH_LIMIT = 10;

interface HistoryItem {
  historyId: string;
  agentType: EngineSwitchSessionView["agentType"];
  role: Message["role"];
  question: number | null;
  content: string;
  toolCalls?: Message["toolCalls"];
  toolCallId?: string;
  isError?: boolean;
}

const isRecallTool = (name: string) => /(?:^|[_-])session_history$/.test(name);

/** Only queried on explicit tool calls. The switch and display paths stay lazy. */
export class EngineThreadHistoryRecall {
  constructor(
    private readonly repository: EngineSwitchRepository,
    private readonly loadSession: (sessionId: string) => Promise<EngineSwitchSessionView>,
  ) {}

  available(sessionId: string): boolean {
    const key = this.repository.records.threadOfSession(sessionId);
    return !!key && this.repository.threads.get(key)?.currentSessionId === sessionId;
  }

  async lookup(sessionId: string, input: unknown) {
    const args = sessionHistoryRequest.parse(input);
    const key = this.repository.records.threadOfSession(sessionId);
    const thread = key && this.repository.threads.get(key);
    if (!thread || thread.currentSessionId !== sessionId) throw new Error("This session is not the active phase of a switched conversation");
    const records = this.repository.records.list(thread.threadKey);
    const handoffs = records.flatMap(record => {
      const handoff = this.repository.handoffs.byRecord(record.id);
      return handoff ? [handoff] : [];
    });
    const legacySources = new Map<string, EngineSwitchSessionView>();
    let partial = false;
    for (const record of records) {
      if (record.sourceSnapshot || legacySources.has(record.fromSessionId)) continue;
      try { legacySources.set(record.fromSessionId, await this.loadSession(record.fromSessionId)); }
      catch { partial = true; }
    }
    let active: EngineSwitchSessionView;
    try { active = await this.loadSession(sessionId); }
    catch {
      partial = true;
      active = { id: sessionId, agentType: thread.currentAgentType, title: "", cwd: "", status: "idle", occupancy: "available", messages: [] };
    }
    if (this.repository.threads.get(thread.threadKey)?.currentSessionId !== sessionId) throw new Error("Conversation switched while reading history");
    const phases = engineThreadPhases(records, active, legacySources, handoffs);
    const items: HistoryItem[] = [];
    let question = 0;
    for (const phase of phases) {
      if (phase.boundaryUncertain) partial = true;
      const recallIds = new Set(phase.messages.flatMap(message => (message.toolCalls ?? []).filter(call => isRecallTool(call.name)).map(call => call.id)));
      for (const message of phase.messages) {
        if (message.role === "system" || message.name === "__thread_switch__" || (message.toolCallId && recallIds.has(message.toolCallId))) continue;
        if (isIndexedUserMessage(message)) question++;
        const toolCalls = message.toolCalls?.filter(call => !isRecallTool(call.name));
        if (!message.content.trim() && !toolCalls?.length) continue;
        if (!message.historyId) continue;
        items.push({ historyId: message.historyId, agentType: phase.agentType, role: message.role,
          question: question || null, content: message.content,
          ...(toolCalls?.length ? { toolCalls } : {}),
          ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
          ...(message.isError ? { isError: true } : {}) });
      }
    }
    const offset = args.offset ?? 0;
    if (args.query !== undefined) {
      const keyword = args.query.normalize("NFKC").toLowerCase();
      const matches = items.flatMap(item => {
        const text = [item.content, ...(item.toolCalls ?? []).map(call => JSON.stringify(call))].join("\n");
        const index = text.normalize("NFKC").toLowerCase().indexOf(keyword);
        if (index < 0) return [];
        return [{ historyId: item.historyId, agentType: item.agentType, role: item.role, question: item.question,
          preview: text.slice(Math.max(0, index - 160), index + keyword.length + 240) }];
      }).reverse();
      return { partial, totalMatches: matches.length, matches: matches.slice(offset, offset + MATCH_LIMIT),
        nextOffset: offset + MATCH_LIMIT < matches.length ? offset + MATCH_LIMIT : null };
    }
    const matched = items.filter(item => args.historyId !== undefined ? item.historyId === args.historyId : item.question === args.question);
    const text = matched.length ? JSON.stringify(matched) : "";
    return { partial, totalMatches: matched.length, content: text.slice(offset, offset + PAGE_SIZE),
      nextOffset: offset + PAGE_SIZE < text.length ? offset + PAGE_SIZE : null };
  }
}

/** CA uses the same scoped lookup and keeps the large result model-only. */
export class EngineThreadHistoryTool implements ITool {
  readonly name = SESSION_HISTORY_TOOL.name;
  readonly description = SESSION_HISTORY_TOOL.description;
  readonly parameters = SESSION_HISTORY_TOOL.inputSchema;
  readonly schema = sessionHistoryRequest;

  constructor(
    private readonly recall: { lookup(sessionId: string, input: unknown): Promise<{ totalMatches: number }> },
    private readonly sessionId: string,
    private readonly contextSessionId = sessionId,
  ) {}

  async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    if (ctx.sessionId !== this.contextSessionId) return { toolCallId: "", content: "History lookup is scoped to the switched conversation.", isError: true };
    try {
      const result = await this.recall.lookup(this.sessionId, params);
      return { toolCallId: "", content: `Session history: ${result.totalMatches} matching items`, modelContent: JSON.stringify(result) };
    } catch (error) {
      return { toolCallId: "", content: error instanceof Error ? error.message : "Session history unavailable", isError: true };
    }
  }
}
