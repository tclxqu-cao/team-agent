import type { AgentEvent, Message, ToolCall } from "@agent/core";
import { harnessRecord, type HarnessRecord } from "./deepseek-harness-client.js";
import { stripTodoCommandBridgeInstructions } from "../../todo-mcp/command-bridge.js";

const text = (value: unknown) => typeof value === "string" ? value : "";
const HARNESS_CONTEXT_PREFIX = "__native_harness_context:";
const HARNESS_STEERED_PREFIX = "__native_steered:harness:";

export function isHarnessContextMessage(message: Message): boolean {
  return message.name?.startsWith(HARNESS_CONTEXT_PREFIX) === true;
}

export function isHarnessSteeredMessage(message: Message): boolean {
  return message.name?.startsWith(HARNESS_STEERED_PREFIX) === true;
}

export function harnessContent(value: unknown, type = "text"): string {
  return Array.isArray(value) ? value.map(block => { const item = harnessRecord(block); return item.type === type ? text(item.text) : ""; }).join("") : text(value);
}

export function harnessToolCall(data: HarnessRecord): ToolCall {
  let args: unknown = data.arguments;
  if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = { input: args }; } }
  return { id: text(data.callId), name: data.name === "ask_user_question" ? "ask_user" : text(data.name), arguments: args && typeof args === "object" && !Array.isArray(args) ? args as HarnessRecord : { input: args } };
}

export function harnessMessage(event: HarnessRecord): Message | null {
  const data = harnessRecord(event.data);
  const raw = event.type === "user/message" ? data : data.message ? harnessRecord(data.message) : null;
  if (!raw || !["user", "assistant", "tool"].includes(text(raw.role))) return null;
  const reasoning = raw.role === "assistant" && Array.isArray(raw.content)
    ? harnessContent(raw.content, "reasoning") : "";
  const sourceKind = raw.source && typeof raw.source === "object" ? text(harnessRecord(raw.source).kind) : "";
  return {
    role: raw.role as Message["role"], content: raw.role === "user" ? stripTodoCommandBridgeInstructions(harnessContent(raw.content)) : harnessContent(raw.content), historyId: `dsh:${event.seq}`,
    // Harness also sends injected model context as user/message.
    ...(raw.role === "user" && sourceKind && sourceKind !== "user" ? { name: `${HARNESS_CONTEXT_PREFIX}${sourceKind}` } : {}),
    ...(typeof raw.toolCallId === "string" ? { toolCallId: raw.toolCallId, isError: raw.isError === true } : {}),
    presentation: { nativeMessageId: `dsh:${event.seq}`, ...(reasoning ? { reasoning: [{ itemId: `dsh:${event.seq}`, sectionIndex: 0, text: reasoning }] } : {}) },
  };
}

/** Replay official surface replacements before projecting the shared chat model. */
export function decodeHarnessHistory(records: HarnessRecord[]): {
  messages: Message[];
  events: AgentEvent[];
  userImageBlocks: Map<Message, HarnessRecord[]>;
} {
  const surface: Array<{ event: HarnessRecord; message: Message }> = [];
  const events: AgentEvent[] = [];
  let activeTurn: number | null = null;
  let hasTurnInput = false;
  for (const record of records) {
    const event = harnessRecord(record.event);
    const data = harnessRecord(event.data);
    if (event.type === "turn/start" || event.type === "turn/end") {
      activeTurn = event.type === "turn/start" && Number.isSafeInteger(data.turn) ? Number(data.turn) : null;
      hasTurnInput = false;
    }
    if (event.surfaceOp && typeof event.surfaceOp === "object") {
      const op = harnessRecord(event.surfaceOp);
      if (op.op === "replace") {
        const start = surface.findIndex(item => item.event.seq === op.startSeq);
        const end = surface.findIndex(item => item.event.seq === op.endSeq);
        if (start >= 0 && end >= start) surface.splice(start, end - start + 1);
      }
    }
    const message = harnessMessage(event);
    if (message?.role === "user" && !isHarnessContextMessage(message) && activeTurn !== null) {
      // User clarifications spliced into an open Harness turn remain visible,
      // but do not cut off reconciliation of that turn's streamed answer.
      if (hasTurnInput) message.name = `${HARNESS_STEERED_PREFIX}${activeTurn}:${event.seq}`;
      hasTurnInput = true;
    }
    if (message) surface.push({ event, message });
    if (event.type === "tool/call") {
      const toolCall = harnessToolCall(data);
      const owner = [...surface].reverse().find(item => item.message.role === "assistant" && harnessRecord(item.event.data).step === data.step && harnessRecord(item.event.data).turn === data.turn);
      if (owner) owner.message.toolCalls = [...owner.message.toolCalls ?? [], toolCall];
      events.push({ type: "tool_call", toolCall });
    } else if (event.type === "tool/result" && message) events.push({ type: "tool_result", result: { toolCallId: message.toolCallId || "", content: message.content, isError: message.isError } });
  }
  // Keep injected records in the replay surface so replacements and tool
  // ownership retain their native sequence, but do not show them as user input.
  const messages: Message[] = [];
  const userImageBlocks = new Map<Message, HarnessRecord[]>();
  for (const { event, message } of surface) {
    if (isHarnessContextMessage(message)) continue;
    messages.push(message);
    if (message.role !== "user") continue;
    const content = harnessRecord(event.data).content;
    if (!Array.isArray(content)) continue;
    const images = content.map(harnessRecord).filter(block => block.type === "image");
    if (images.length) userImageBlocks.set(message, images);
  }
  return { messages, events, userImageBlocks };
}

export function harnessChunkEvent(frame: HarnessRecord): AgentEvent | null {
  if (frame.type !== "chunk") return null;
  const chunk = harnessRecord(frame.chunk);
  if (chunk.type === "text-delta") return { type: "text_chunk", text: text(chunk.text), itemId: text(frame.attemptId), turnId: text(frame.attemptId) };
  if (chunk.type === "reasoning-delta") return { type: "reasoning_summary_delta", itemId: text(frame.attemptId), sectionIndex: Number(chunk.index) || 0, delta: text(chunk.text) };
  return null;
}
