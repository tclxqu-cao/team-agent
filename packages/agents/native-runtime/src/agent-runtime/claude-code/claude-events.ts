import { type SDKMessage, type SDKActiveGoalMessage } from "@anthropic-ai/claude-agent-sdk";
import { type AgentEvent, type NativeSubagentActivity, type TokenUsage } from "@agent/core";
import { claudeBlockToToolCall, textFromContent, claudeReasoningFromBlocks } from "./claude-messages.js";
import { asRecord } from "./claude-value.js";

export function claudeSdkMessageToEvents(
  message: SDKMessage | SDKActiveGoalMessage,
  hasStreamedText: boolean,
  hasStreamedReasoning = false,
): AgentEvent[] {
  if (message.type === "active_goal") {
    if (!message.value) return [];
    return [{
      type: "runtime_progress",
      progressId: "claude:goal",
      phase: "status",
      label: "正在推进目标",
      current: message.value.iterations,
      detail: message.value.last_reason || message.value.condition,
    }];
  }
  if (parentToolUseId(message)) return [];
  if (message.type === "stream_event") {
    const event = message.event as unknown as Record<string, unknown>;
    if (event.type === "content_block_delta") {
      const delta = asRecord(event.delta);
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        return [{ type: "text_chunk", text: delta.text }];
      }
      if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
        const sectionIndex = typeof event.index === "number" && Number.isSafeInteger(event.index) && event.index >= 0
          ? event.index
          : 0;
        return [{
          type: "reasoning_summary_delta",
          itemId: "claude:thinking",
          sectionIndex,
          delta: delta.thinking,
        }];
      }
    }
    return [];
  }
  if (message.type === "tool_progress") {
    if (
      typeof message.tool_use_id !== "string"
      || typeof message.elapsed_time_seconds !== "number"
      || !Number.isFinite(message.elapsed_time_seconds)
    ) return [];
    return [{
      type: "runtime_progress",
      progressId: `claude:tool:${message.tool_use_id}`,
      phase: "tool",
      label: typeof message.tool_name === "string" && message.tool_name
        ? `正在使用 ${message.tool_name}`
        : "正在使用工具",
      toolCallId: message.tool_use_id,
      elapsedSeconds: Math.max(0, message.elapsed_time_seconds),
      detail: `${Math.max(0, Math.round(message.elapsed_time_seconds))} 秒`,
    }];
  }
  if (message.type === "system" && message.subtype === "thinking_tokens") {
    if (typeof message.estimated_tokens !== "number" || !Number.isFinite(message.estimated_tokens)) return [];
    const estimatedTokens = Math.max(0, Math.round(message.estimated_tokens));
    return [{
      type: "runtime_progress",
      progressId: "claude:thinking",
      phase: "thinking",
      label: "正在思考",
      current: estimatedTokens,
      detail: `${estimatedTokens.toLocaleString("en-US")} tokens`,
    }];
  }
  if (message.type === "system" && message.subtype === "api_retry") {
    if (
      typeof message.attempt !== "number"
      || typeof message.max_retries !== "number"
      || !Number.isFinite(message.attempt)
      || !Number.isFinite(message.max_retries)
    ) return [];
    const attempt = Math.max(0, Math.round(message.attempt));
    const maxRetries = Math.max(0, Math.round(message.max_retries));
    return [{
      type: "runtime_progress",
      progressId: "claude:api-retry",
      phase: "retry",
      label: "请求重试",
      current: attempt,
      total: maxRetries,
      detail: `${attempt}/${maxRetries}`,
    }];
  }
  if (message.type === "system" && message.subtype === "status" && message.status) {
    const label = message.status === "compacting" ? "正在压缩上下文" : "正在请求模型";
    return [{
      type: "runtime_progress",
      progressId: "claude:status",
      phase: "status",
      label,
    }];
  }
  if (message.type === "system" && message.subtype === "informational") {
    if (typeof message.content !== "string" || !message.content.trim()) return [];
    return [{
      type: "runtime_progress",
      progressId: message.tool_use_id ? `claude:info:${message.tool_use_id}` : "claude:info",
      phase: "status",
      label: message.content.trim(),
      ...(message.tool_use_id ? { toolCallId: message.tool_use_id } : {}),
    }];
  }
  if (message.type === "system" && message.subtype === "hook_progress") {
    if (typeof message.hook_name !== "string" || !message.hook_name.trim()) return [];
    return [{
      type: "runtime_progress",
      progressId: `claude:hook:${message.hook_id}`,
      phase: "status",
      label: `正在运行 ${message.hook_name.trim()}`,
      detail: typeof message.hook_event === "string" && message.hook_event.trim()
        ? message.hook_event.trim()
        : undefined,
    }];
  }
  if (message.type === "system" && message.subtype === "task_progress") {
    if (typeof message.task_id !== "string" || typeof message.description !== "string" || !message.description.trim()) return [];
    const elapsedSeconds = typeof message.usage?.duration_ms === "number" && Number.isFinite(message.usage.duration_ms)
      ? Math.max(0, Math.round(message.usage.duration_ms / 1000))
      : undefined;
    return [{
      type: "runtime_progress",
      progressId: `claude:task:${message.task_id}`,
      phase: "status",
      label: message.description.trim(),
      ...(message.tool_use_id ? { toolCallId: message.tool_use_id } : {}),
      ...(elapsedSeconds === undefined ? {} : { elapsedSeconds, detail: `${elapsedSeconds} 秒` }),
    }];
  }
  if (message.type === "assistant") {
    const events: AgentEvent[] = [];
    const blocks = Array.isArray(message.message.content) ? message.message.content : [];
    if (!hasStreamedReasoning) {
      for (const section of claudeReasoningFromBlocks(blocks)) {
        events.push({
          type: "reasoning_summary_delta",
          itemId: section.itemId,
          sectionIndex: section.sectionIndex,
          delta: section.text,
        });
      }
    }
    if (!hasStreamedText) {
      const text = textFromContent(blocks);
      if (text) events.push({ type: "text_chunk", text, ...(message.uuid ? { nativeMessageId: message.uuid, nativeTextOffset: 0 } : {}) });
    }
    for (const block of blocks) {
      const toolCall = claudeBlockToToolCall(block);
      if (toolCall) events.push({ type: "tool_call", toolCall });
    }
    return events;
  }
  if (message.type === "user") {
    const content = message.message.content;
    if (!Array.isArray(content)) return [];
    return content.flatMap((block): AgentEvent[] => {
      const record = asRecord(block);
      if (record.type !== "tool_result" || typeof record.tool_use_id !== "string") return [];
      return [{
        type: "tool_result",
        result: {
          toolCallId: record.tool_use_id,
          content: textFromContent(record.content),
          isError: record.is_error === true,
        },
      }];
    });
  }
  return [];
}

// Result usage covers the current turn's main loop (not the full query or its
// subagents). This context-ring approximation is separate from terminal usage.
const CLAUDE_DEFAULT_CONTEXT_WINDOW = 200_000;
export function claudeContextUsageEvent(
  message: Extract<SDKMessage, { type: "result" }>,
  requestIndex: number,
): AgentEvent | null {
  const usage = "usage" in message && typeof message.usage === "object" && message.usage !== null
    ? (message.usage as Record<string, unknown>)
    : null;
  if (!usage) return null;
  const tokens = (key: string) => {
    const value = usage[key];
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  };
  const promptTokens = tokens("input_tokens") + tokens("cache_read_input_tokens") + tokens("cache_creation_input_tokens");
  const outputTokens = tokens("output_tokens");
  const totalTokens = promptTokens + outputTokens;
  if (totalTokens <= 0) return null;
  return {
    type: "context_usage",
    usage: {
      requestIndex,
      providerId: "claude",
      modelId: "model" in message && typeof message.model === "string" ? message.model : "claude",
      maxTokens: CLAUDE_DEFAULT_CONTEXT_WINDOW,
      totalTokens,
      ratio: Math.min(totalTokens / CLAUDE_DEFAULT_CONTEXT_WINDOW, 1),
      estimationMode: "heuristic",
      segments: [
        { category: "conversationHistory", tokens: promptTokens },
        ...(outputTokens > 0 ? [{ category: "assistantMessages", tokens: outputTokens }] : []),
      ],
    },
  } as AgentEvent;
}

export function claudeResultMetadata(
  message: Extract<SDKMessage, { type: "result" }>,
): { usage?: TokenUsage; durationMs?: number } {
  const usage = claudeResultUsage(message.usage);
  const durationMs = typeof message.duration_ms === "number"
    && Number.isFinite(message.duration_ms) && message.duration_ms >= 0
    ? message.duration_ms
    : undefined;
  return {
    ...(usage ? { usage } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function claudeResultUsage(value: unknown): TokenUsage | undefined {
  const usage = asRecord(value);
  const input = claudeTokenCount(usage.input_tokens);
  const outputTokens = claudeTokenCount(usage.output_tokens);
  const cacheReadTokens = claudeTokenCount(usage.cache_read_input_tokens);
  const cacheWriteTokens = claudeTokenCount(usage.cache_creation_input_tokens);
  if (input === undefined || outputTokens === undefined) return undefined;
  if ((usage.cache_read_input_tokens !== undefined && cacheReadTokens === undefined)
    || (usage.cache_creation_input_tokens !== undefined && cacheWriteTokens === undefined)) return undefined;
  // Anthropic input_tokens excludes cache reads/writes; our inputTokens includes them.
  const inputTokens = input + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const totalTokens = inputTokens + outputTokens;
  if (!Number.isSafeInteger(totalTokens)) return undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    source: "runtime",
    // SDK result.usage excludes subagents, sidechains, and auxiliary calls.
    coverage: "partial",
  };
}

function claudeTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function claudeResultToEvent(
  message: Extract<SDKMessage, { type: "result" }>,
  streamedText: string,
): Extract<AgentEvent, { type: "done" | "error" }> {
  const metadata = claudeResultMetadata(message);
  if (message.subtype === "success" && !message.is_error) {
    return { type: "done", finalText: message.result || streamedText, ...metadata };
  }
  const text = "result" in message && typeof message.result === "string"
    ? message.result
    : "errors" in message && Array.isArray(message.errors)
      ? message.errors.join("\n")
      : "Claude Code run failed";
  return { type: "error", message: text || "Claude Code run failed", ...metadata };
}

export function parentToolUseId(message: SDKMessage): string | null {
  if (!("parent_tool_use_id" in message)) return null;
  return typeof message.parent_tool_use_id === "string" && message.parent_tool_use_id
    ? message.parent_tool_use_id
    : null;
}

export function finiteSeconds(durationMs: number): number | undefined {
  return Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs / 1000)) : undefined;
}

export function finiteCount(value: number): number | undefined {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : undefined;
}

export function claudeTaskStatus(
  status: "pending" | "running" | "completed" | "failed" | "killed" | "paused",
): NativeSubagentActivity["status"] {
  if (status === "completed" || status === "failed") return status;
  if (status === "killed") return "stopped";
  return "running";
}
