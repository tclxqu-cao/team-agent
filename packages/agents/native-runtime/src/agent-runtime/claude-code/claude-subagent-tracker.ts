import { type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { type AgentEvent, type NativeSubagentActivity } from "@agent/core";
import { parentToolUseId, finiteSeconds, finiteCount, claudeTaskStatus } from "./claude-events.js";
import {
  appendClaudeText,
  appendClaudeToolCall,
  appendClaudeToolResult,
  claudeBlockToToolCall,
  textFromContent,
} from "./claude-messages.js";
import { asRecord } from "./claude-value.js";

export interface ClaudeSubagentMetadata {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  spawnDepth?: number;
}

interface TrackedClaudeSubagent {
  activity: NativeSubagentActivity;
  ambient: boolean;
  settled: boolean;
  streamedText: boolean;
}

export class ClaudeSubagentTracker {
  private readonly tasks = new Map<string, TrackedClaudeSubagent>();

  consume(message: SDKMessage): AgentEvent[] {
    if (message.type === "system" && message.subtype === "task_started") {
      if (
        message.ambient === true
        || message.skip_transcript === true
        || (message.task_type !== "local_agent" && !message.subagent_type)
        || typeof message.tool_use_id !== "string"
      ) return [];
      const tracked: TrackedClaudeSubagent = {
        ambient: false,
        settled: false,
        streamedText: false,
        activity: {
          taskId: message.task_id,
          parentToolCallId: message.tool_use_id,
          agentName: message.subagent_type,
          description: message.description.trim(),
          status: "running",
          isBackgrounded: message.is_backgrounded,
          spawnDepth: message.spawn_depth,
          messages: [],
        },
      };
      this.tasks.set(message.task_id, tracked);
      return [this.update(tracked)];
    }

    if (message.type === "system" && message.subtype === "task_progress") {
      const tracked = this.tasks.get(message.task_id);
      if (!tracked || tracked.ambient) return [];
      tracked.activity = {
        ...tracked.activity,
        description: message.description.trim() || tracked.activity.description,
        agentName: message.subagent_type ?? tracked.activity.agentName,
        summary: message.summary?.trim() || tracked.activity.summary,
        lastToolName: message.last_tool_name ?? tracked.activity.lastToolName,
        elapsedSeconds: finiteSeconds(message.usage.duration_ms),
        toolUses: finiteCount(message.usage.tool_uses),
      };
      return [this.update(tracked)];
    }

    if (message.type === "system" && message.subtype === "task_updated") {
      const tracked = this.tasks.get(message.task_id);
      if (!tracked || tracked.ambient) return [];
      tracked.activity = {
        ...tracked.activity,
        status: message.patch.status ? claudeTaskStatus(message.patch.status) : tracked.activity.status,
        description: message.patch.description?.trim() || tracked.activity.description,
        isBackgrounded: message.patch.is_backgrounded ?? tracked.activity.isBackgrounded,
        summary: message.patch.error?.trim() || tracked.activity.summary,
      };
      return [this.update(tracked)];
    }

    if (message.type === "system" && message.subtype === "task_notification") {
      const tracked = this.tasks.get(message.task_id);
      if (!tracked || tracked.ambient || message.ambient === true || message.skip_transcript === true) return [];
      tracked.activity = {
        ...tracked.activity,
        status: message.status,
        summary: message.summary?.trim() || tracked.activity.summary,
        elapsedSeconds: message.usage ? finiteSeconds(message.usage.duration_ms) : tracked.activity.elapsedSeconds,
        toolUses: message.usage ? finiteCount(message.usage.tool_uses) : tracked.activity.toolUses,
      };
      tracked.settled = true;
      return [this.update(tracked)];
    }

    const parentToolCallId = parentToolUseId(message);
    if (!parentToolCallId) return [];
    const tracked = [...this.tasks.values()].find(
      (candidate) => candidate.activity.parentToolCallId === parentToolCallId && !candidate.ambient,
    );
    if (!tracked) return [];

    if (message.type === "stream_event") {
      const event = message.event as unknown as Record<string, unknown>;
      if (event.type !== "content_block_delta") return [];
      const delta = asRecord(event.delta);
      if (delta.type !== "text_delta" || typeof delta.text !== "string" || !delta.text) return [];
      tracked.activity = {
        ...tracked.activity,
        messages: appendClaudeText(tracked.activity.messages, delta.text),
      };
      tracked.streamedText = true;
      return [this.update(tracked)];
    }

    if (message.type === "assistant") {
      let messages = tracked.activity.messages;
      const blocks = Array.isArray(message.message.content) ? message.message.content : [];
      const text = textFromContent(blocks);
      if (text && !tracked.streamedText) messages = appendClaudeText(messages, text);
      for (const block of blocks) {
        const toolCall = claudeBlockToToolCall(block);
        if (toolCall) messages = appendClaudeToolCall(messages, toolCall);
      }
      tracked.streamedText = false;
      if (messages === tracked.activity.messages) return [];
      tracked.activity = { ...tracked.activity, messages };
      return [this.update(tracked)];
    }

    if (message.type === "user") {
      const content = message.message.content;
      if (!Array.isArray(content)) return [];
      let messages = tracked.activity.messages;
      for (const block of content) {
        const record = asRecord(block);
        if (record.type !== "tool_result" || typeof record.tool_use_id !== "string") continue;
        messages = appendClaudeToolResult(
          messages,
          record.tool_use_id,
          textFromContent(record.content),
          record.is_error === true,
        );
      }
      if (messages === tracked.activity.messages) return [];
      tracked.activity = { ...tracked.activity, messages };
      return [this.update(tracked)];
    }
    return [];
  }

  hasActiveBackgroundTasks(): boolean {
    return [...this.tasks.values()].some(
      ({ activity, ambient, settled }) => !ambient && !settled && activity.isBackgrounded === true,
    );
  }

  stopActive(): AgentEvent[] {
    const events: AgentEvent[] = [];
    for (const tracked of this.tasks.values()) {
      if (tracked.ambient || tracked.settled) continue;
      tracked.activity = { ...tracked.activity, status: "stopped" };
      events.push(this.update(tracked));
    }
    return events;
  }

  private update(tracked: TrackedClaudeSubagent): Extract<AgentEvent, { type: "native_subagent_update" }> {
    return {
      type: "native_subagent_update",
      activity: {
        ...tracked.activity,
        messages: tracked.activity.messages.map((message) => ({
          ...message,
          ...(message.toolCalls ? { toolCalls: message.toolCalls.map((toolCall) => ({ ...toolCall })) } : {}),
        })),
      },
    };
  }
}
