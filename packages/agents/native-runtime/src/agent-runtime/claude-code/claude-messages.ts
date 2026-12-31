import { type SDKUserMessage, type SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { type Message, type MessageAttachment, type ReasoningSummarySection, type ToolCall } from "@agent/core";
import { parseImageDataUrls } from "../attachments/image-input.js";
import { asRecord } from "./claude-value.js";

export function claudeUserMessage(
  input: string,
  priority?: SDKUserMessage["priority"],
  images?: string[],
): SDKUserMessage {
  const parsedImages = parseImageDataUrls(images);
  const content = parsedImages.length > 0
    ? [
        { type: "text" as const, text: input },
        ...parsedImages.map((image) => ({
          type: "image" as const,
          source: {
            type: "base64" as const,
            media_type: image.mimeType,
            data: image.base64,
          },
        })),
      ]
    : input;
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    ...(priority ? { priority } : {}),
  };
}

export function claudeHistoryToMessages(history: SessionMessage[], includeReasoning = true, steeringIds?: ReadonlySet<string>): Message[] {
  const result: Message[] = [];
  for (const entry of history) {
    if (entry.type !== "user" && entry.type !== "assistant") continue;
    const message = asRecord(entry.message);
    const content = message.content;
    if (entry.type === "assistant") {
      const blocks = Array.isArray(content) ? content : [];
      const text = textFromContent(content);
      const reasoning = includeReasoning ? claudeReasoningFromBlocks(blocks) : [];
      const toolCalls = blocks.map(claudeBlockToToolCall).filter((call): call is ToolCall => call !== null);
      if (text || toolCalls.length || reasoning.length) {
        result.push({
          role: "assistant",
          content: text,
          ...(toolCalls.length ? { toolCalls } : {}),
          ...(reasoning.length || entry.uuid ? { presentation: {
            ...(reasoning.length ? { reasoning } : {}),
            ...(entry.uuid ? { nativeMessageId: entry.uuid, forkPoint: { messageId: entry.uuid } } : {}),
          } } : {}),
        });
      }
      continue;
    }

    const blocks = Array.isArray(content) ? content : [];
    const text = textFromContent(content);
    const attachments = claudeImageAttachments(blocks);
    if (text || attachments.length > 0) {
      // The SDK persists the slash command while the broker tracks its objective.
      const goal = text.match(/^\/goal\s+([\s\S]+)$/i)?.[1].trim();
      result.push({
        role: "user",
        content: goal || text,
        ...(steeringIds?.has(entry.uuid) ? { name: `__native_steered:${entry.uuid}` } : {}),
        ...(entry.uuid || goal || attachments.length ? { presentation: {
          ...(entry.uuid ? { nativeMessageId: entry.uuid } : {}),
          ...(goal ? { isGoal: true } : {}),
          ...(attachments.length ? { attachments } : {}),
        } } : {}),
      });
    }
    for (const block of blocks) {
      const record = asRecord(block);
      if (record.type !== "tool_result" || typeof record.tool_use_id !== "string") continue;
      result.push({
        role: "tool",
        content: textFromContent(record.content),
        toolCallId: record.tool_use_id,
      });
    }
  }
  return result;
}

function claudeImageAttachments(blocks: unknown[]): MessageAttachment[] {
  const attachments: MessageAttachment[] = [];
  for (const block of blocks) {
    const record = asRecord(block);
    if (record.type !== "image") continue;
    const source = asRecord(record.source);
    const mimeType = source.media_type;
    const data = source.data;
    if (source.type !== "base64" || typeof mimeType !== "string" || typeof data !== "string") continue;
    const extension = mimeType === "image/jpeg"
      ? "jpg"
      : mimeType === "image/png"
        ? "png"
        : mimeType === "image/gif"
          ? "gif"
          : mimeType === "image/webp"
            ? "webp"
            : null;
    if (!extension) continue;
    attachments.push({
      type: "image",
      name: `image-${attachments.length + 1}.${extension}`,
      dataUrl: `data:${mimeType};base64,${data}`,
    });
  }
  return attachments;
}

export function appendClaudeText(messages: Message[], text: string): Message[] {
  if (!text) return messages;
  const last = messages[messages.length - 1];
  if (last?.role === "assistant" && !last.toolCalls?.length) {
    return [...messages.slice(0, -1), { ...last, content: last.content + text }];
  }
  return [...messages, { role: "assistant", content: text }];
}

export function appendClaudeToolCall(messages: Message[], toolCall: ToolCall): Message[] {
  const last = messages[messages.length - 1];
  if (last?.role === "assistant") {
    return [
      ...messages.slice(0, -1),
      { ...last, toolCalls: [...(last.toolCalls ?? []), toolCall] },
    ];
  }
  return [...messages, { role: "assistant", content: "", toolCalls: [toolCall] }];
}

export function appendClaudeToolResult(
  messages: Message[],
  toolCallId: string,
  content: string,
  isError: boolean,
): Message[] {
  return [...messages, {
    role: "tool",
    content,
    toolCallId,
    ...(isError ? { name: "error" } : {}),
  }];
}

export function claudeBlockToToolCall(block: unknown): ToolCall | null {
  const record = asRecord(block);
  if (record.type !== "tool_use" || typeof record.id !== "string" || typeof record.name !== "string") return null;
  return {
    id: record.id,
    name: record.name,
    arguments: asRecord(record.input),
  };
}

export function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) => {
      if (typeof block === "string") return [block];
      const record = asRecord(block);
      return record.type === "text" && typeof record.text === "string" ? [record.text] : [];
    })
    .join("\n")
    .trim();
}

export function claudeReasoningFromBlocks(blocks: unknown[]): ReasoningSummarySection[] {
  return blocks.flatMap((block, sectionIndex) => {
    const record = asRecord(block);
    return record.type === "thinking" && typeof record.thinking === "string" && record.thinking
      ? [{ itemId: "claude:thinking", sectionIndex, text: record.thinking }]
      : [];
  });
}
