import {
  CONTEXT_COMPACTION_PROGRESS_ID,
  fileChangeLineStats,
  summarizeFileChanges,
  type AgentEvent,
  type ToolCall,
  type TokenUsage,
} from "@agent/core";
import { type RpcNotification } from "../transport/codex-app-server-client.js";
import { type CodexItem } from "../session/codex-thread.js";
import { asRecord } from "../transport/codex-errors.js";

export function codexReasoningNotificationToEvent(
  message: RpcNotification,
): Extract<AgentEvent, { type: "reasoning_summary_delta" }> | null {
  if (
    message.method !== "item/reasoning/summaryTextDelta"
    && message.method !== "item/reasoning/summaryPartAdded"
  ) return null;
  const params = asRecord(message.params);
  const itemId = params.itemId;
  const sectionIndex = params.summaryIndex;
  if (
    typeof itemId !== "string"
    || !itemId
    || typeof sectionIndex !== "number"
    || !Number.isSafeInteger(sectionIndex)
    || sectionIndex < 0
  ) return null;
  const delta = message.method === "item/reasoning/summaryPartAdded" ? "" : params.delta;
  if (typeof delta !== "string") return null;
  return {
    type: "reasoning_summary_delta",
    itemId,
    sectionIndex,
    delta,
  };
}

export function codexProgressNotificationToEvent(message: RpcNotification): Extract<AgentEvent, { type: "runtime_progress" }> | null {
  const item = asRecord(asRecord(message.params).item);
  if (item.type === "contextCompaction" && (message.method === "item/started" || message.method === "item/completed")) {
    const completed = message.method === "item/completed";
    return {
      type: "runtime_progress",
      progressId: CONTEXT_COMPACTION_PROGRESS_ID,
      ...(typeof item.id === "string" && item.id ? { itemId: item.id } : {}),
      phase: "status",
      label: completed ? "上下文已压缩" : "正在压缩上下文",
      status: completed ? "completed" : "running",
    };
  }
  if (message.method === "turn/started") {
    return {
      type: "runtime_progress",
      progressId: "codex:status",
      phase: "status",
      label: "正在开始处理",
    };
  }
  if (message.method !== "item/started") return null;
  if (item.type !== "reasoning" || typeof item.id !== "string" || !item.id) return null;
  return {
    type: "runtime_progress",
    progressId: `codex:reasoning:${item.id}`,
    phase: "thinking",
    label: "正在思考",
  };
}

export function codexItemToToolCall(item?: CodexItem): ToolCall | null {
  if (!item?.id) return null;
  if (item.type === "imageView" && typeof item.path === "string" && item.path.trim()) {
    return { id: item.id, name: "view_image", arguments: { path: item.path } };
  }
  if (item.type === "subAgentActivity") {
    return {
      id: item.id,
      name: "codex:subagentActivity",
      arguments: {
        kind: item.kind,
        agentThreadId: item.agentThreadId,
        agentPath: item.agentPath,
        ...(typeof item.model === "string" ? { model: item.model } : {}),
        ...(typeof item.reasoningEffort === "string" ? { reasoningEffort: item.reasoningEffort } : {}),
      },
    };
  }
  if (item.type === "collabAgentToolCall") {
    return {
      id: item.id,
      name: `codex:${String(item.tool)}`,
      arguments: {
        senderThreadId: item.senderThreadId,
        receiverThreadIds: item.receiverThreadIds,
        ...(typeof item.prompt === "string" ? { prompt: item.prompt } : {}),
        ...(typeof item.model === "string" ? { model: item.model } : {}),
        ...(typeof item.reasoningEffort === "string" ? { reasoningEffort: item.reasoningEffort } : {}),
      },
    };
  }
  if (item.type === "commandExecution") {
    const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
    const readAction = actions.length === 1 ? asRecord(actions[0]) : null;
    if (readAction?.type === "read" && typeof readAction.path === "string" && readAction.path) {
      return {
        id: item.id,
        name: "read_file",
        arguments: {
          file_path: readAction.path,
          command: item.command,
          cwd: item.cwd,
        },
      };
    }
    return { id: item.id, name: "shell", arguments: { command: item.command, cwd: item.cwd } };
  }
  if (item.type === "fileChange") {
    const changes = Array.isArray(item.changes) ? item.changes.map((change) => {
      const record = asRecord(change);
      const lineStats = fileChangeLineStats(record);
      return { ...record, ...(lineStats ? { lineStats } : {}) };
    }) : [];
    return { id: item.id, name: "apply_patch", arguments: { changes, fileChangeSummary: summarizeFileChanges(changes) } };
  }
  if (item.type === "mcpToolCall") {
    return { id: item.id, name: `${String(item.server)}:${String(item.tool)}`, arguments: asRecord(item.arguments) };
  }
  if (item.type === "dynamicToolCall") {
    return { id: item.id, name: String(item.tool), arguments: asRecord(item.arguments) };
  }
  return null;
}

export function codexItemToToolResult(item?: CodexItem): { toolCallId: string; content: string; isError?: boolean } | null {
  if (!item?.id) return null;
  if (item.type === "imageView" && typeof item.path === "string" && item.path.trim()) {
    return { toolCallId: item.id, content: "" };
  }
  if (item.type === "subAgentActivity") {
    return {
      toolCallId: item.id,
      content: JSON.stringify({ kind: item.kind, agentThreadId: item.agentThreadId, agentPath: item.agentPath }),
    };
  }
  if (item.type === "collabAgentToolCall") {
    if (item.status === "inProgress") return null;
    return {
      toolCallId: item.id,
      content: JSON.stringify({ status: item.status, receiverThreadIds: item.receiverThreadIds, agentsStates: item.agentsStates }),
      isError: item.status === "failed",
    };
  }
  if (item.type === "commandExecution") {
    if (item.status === "inProgress") return null;
    return {
      toolCallId: item.id,
      content: typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "",
      isError: item.status === "failed" || item.status === "declined" || (typeof item.exitCode === "number" && item.exitCode !== 0),
    };
  }
  if (item.type === "fileChange") {
    if (item.status === "inProgress") return null;
    return { toolCallId: item.id, content: JSON.stringify(item.changes ?? [], null, 2), isError: item.status === "failed" || item.status === "declined" };
  }
  if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
    return {
      toolCallId: item.id,
      content: JSON.stringify(item.result ?? item.contentItems ?? item.error ?? {}, null, 2),
      isError: Boolean(item.error) || item.success === false,
    };
  }
  return null;
}

export function isCodexInstantToolItem(item?: CodexItem): boolean {
  return item?.type === "imageView" || item?.type === "subAgentActivity" || item?.type === "collabAgentToolCall";
}

export function codexTurnUsage(turn: unknown): TokenUsage | undefined {
  const usage = asRecord(asRecord(turn).usage);
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
  const inputTokens = count(usage.inputTokens ?? usage.input_tokens);
  const outputTokens = count(usage.outputTokens ?? usage.output_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cached = usage.cachedInputTokens ?? usage.cached_input_tokens;
  const cacheReadTokens = count(cached);
  // Codex input already includes cached tokens. They are a subset, not additive.
  if (cached !== undefined && (cacheReadTokens === undefined || cacheReadTokens > inputTokens)) return undefined;
  const totalTokens = inputTokens + outputTokens;
  if (!Number.isSafeInteger(totalTokens)) return undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    source: "runtime",
    coverage: "complete",
  };
}

// The context ring is an estimate; terminal usage reads only verified turn.usage.
const CODEX_DEFAULT_CONTEXT_WINDOW = 272_000;
export function codexContextUsageEvent(turn: unknown, requestIndex: number): AgentEvent | null {
  const turnRecord = asRecord(turn);
  const usage = codexTurnUsage(turn);
  if (!usage || usage.totalTokens <= 0) return null;
  const { inputTokens: promptTokens, outputTokens, totalTokens } = usage;
  const contextWindow = typeof turnRecord.model_context_window === "number"
    && Number.isFinite(turnRecord.model_context_window)
    && turnRecord.model_context_window > 0
    ? Math.round(turnRecord.model_context_window)
    : CODEX_DEFAULT_CONTEXT_WINDOW;
  return {
    type: "context_usage",
    usage: {
      requestIndex,
      providerId: "codex",
      modelId: typeof turnRecord.model === "string" ? turnRecord.model : "codex",
      maxTokens: contextWindow,
      totalTokens,
      ratio: Math.min(totalTokens / contextWindow, 1),
      estimationMode: "heuristic",
      segments: [
        { category: "conversationHistory", tokens: promptTokens },
        ...(outputTokens > 0 ? [{ category: "assistantMessages", tokens: outputTokens }] : []),
      ],
    },
  } as AgentEvent;
}

export function lastCodexAgentText(items: CodexItem[]): string {
  let answer: string | undefined;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    const composerResult = codexPlanText(item)
      ?? (item.type === "exitedReviewMode" && typeof item.review === "string" ? item.review : undefined);
    if (composerResult) return composerResult;
    if (item.type === "agentMessage" && item.delivery !== "async" && typeof item.text === "string") answer ??= item.text;
  }
  return answer ?? "";
}

export function codexPlanText(item: CodexItem): string | undefined {
  return item.type === "plan" && typeof item.text === "string" && item.text.trim() ? item.text : undefined;
}
