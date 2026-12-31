import { basename } from "node:path";
import { cleanEngineHistory, CONTEXT_COMPACTION_PROGRESS_ID, type Message, type MessageAttachment } from "@agent/core";
import { codexSkillPrompt, codexTraceHistoryId, parseExplicitSkillInvocation } from "../session/codex-session-format.js";
import { codexQuestionHistory } from "../execution/codex-questions.js";
import { codexAsyncNoticeText, type CodexRolloutCommentarySnapshot, type CodexRolloutUserMessage } from "./codex-rollout-activity.js";
import { type CodexTurn, type CodexItem } from "../session/codex-thread.js";
import { normalizeCodexUserText } from "./codex-user-text.js";
import { loadCodexImageAttachment } from "./codex-images.js";
import { codexItemToToolCall, codexItemToToolResult, codexPlanText } from "../execution/codex-events.js";
import { asRecord } from "../transport/codex-errors.js";

interface CodexMessageConversionOptions {
  nativeSessionId?: string;
  noticeAnchors?: boolean;
  questionHistory?: ReadonlyMap<string, Message[]>;
  toolResultMode?: "full" | "lazy";
  revision?: string;
  reasoningMaxBytes?: number;
  toolArgumentsMaxBytes?: number;
}

export function codexUserImagePaths(entries: Array<Record<string, unknown>> | undefined): string[] {
  return (entries ?? []).flatMap((entry) => (
    (entry.type === "local_image" || entry.type === "localImage") && typeof entry.path === "string"
      ? [entry.path]
      : []
  ));
}

export function mergeCodexSummaryUserMessages(
  turns: CodexTurn[],
  rolloutMessages: ReadonlyMap<string, CodexRolloutUserMessage[]>,
  readHandoffs: () => { summaryText: string }[],
): CodexTurn[] {
  return turns.map((turn) => {
    const durable = rolloutMessages.get(turn.id);
    if (!durable?.length) return turn;
    const summaryUsers = (turn.items ?? []).filter((item) => item.type === "userMessage");
    const goal = durable.find((message) => message.itemId === `codex-goal:${turn.id}`);
    const users: CodexItem[] = durable.filter((message) => message !== goal).map((message) => ({
      type: "userMessage",
      ...(message.itemId ? { id: message.itemId } : {}),
      content: message.content,
    }));
    for (const summaryUser of summaryUsers) {
      const duplicate = users.some((candidate) => (
        Boolean(summaryUser.id && candidate.id === summaryUser.id)
        || JSON.stringify(candidate.content) === JSON.stringify(summaryUser.content)
      ));
      if (!duplicate) users.unshift(summaryUser);
    }
    return {
      ...turn,
      items: mergeCodexGoalInput([
        ...users,
        ...(turn.items ?? []).filter((item) => item.type !== "userMessage"),
      ], goal && { type: "userMessage", id: goal.itemId, content: goal.content }, readHandoffs),
    };
  });
}

function codexUserMessageText(entries: Array<Record<string, unknown>> | undefined): string {
  return entries?.filter((entry) => entry.type === "text" && typeof entry.text === "string")
    .map((entry) => String(entry.text))
    .join("\n")
    .trim() ?? "";
}

export function mergeCodexGoalInput(
  items: CodexItem[], goal: CodexItem | undefined, readHandoffs: () => { summaryText: string }[],
): CodexItem[] {
  if (!goal) return items;
  const inputIndex = items.findIndex((item) => item.type === "userMessage");
  const input = items[inputIndex];
  const goalText = codexUserMessageText(goal.content as Array<Record<string, unknown>> | undefined);
  const inputText = codexUserMessageText(input?.content as Array<Record<string, unknown>> | undefined);
  // The first input after switching engines carries the handoff; goal/set
  // records just the objective. Keep the native item (including its images)
  // so paging, query anchors and trace segments all count it once.
  const skill = parseExplicitSkillInvocation(goalText);
  if (input && (inputText === goalText || (goal.id && goal.id === input.id)
    || (skill && inputText === codexSkillPrompt(skill))
    || cleanEngineHistory([{ role: "user", content: inputText }], readHandoffs())[0].content === goalText)) {
    return items.map((item, index) => index === inputIndex ? { ...item, isGoal: true } : item);
  }
  return [{ ...goal, isGoal: true }, ...items];
}

export function codexSummaryTurnsToMessages(
  turns: CodexTurn[],
  imageAttachments?: ReadonlyMap<string, MessageAttachment>,
  nativeSessionId?: string,
  questionHistory = codexQuestionHistory(turns, nativeSessionId),
): Message[] {
  const messages: Message[] = [];
  for (const turn of turns) {
    let segmentIndex = 0;
    let answer: Message | undefined;
    const images = codexGeneratedImageTimeline(turn);
    const imageAttachment = (path: string): MessageAttachment => (
      imageAttachments?.get(path) ?? { type: "image", name: basename(path), unavailable: true }
    );
    const legacyFinalAgentMessage = codexLegacyFinalAgentMessage(turn);
    for (const item of turn.items ?? []) {
      const planText = codexPlanText(item);
      if (item.type === "userMessage") {
        const entries = item.content as Array<Record<string, unknown>> | undefined;
        const sourceText = codexUserMessageText(entries);
        if (!sourceText) continue;
        answer = undefined;
        const preceding = images.beforeInput(item);
        if (preceding) {
          messages.push(codexGeneratedImageMessage(turn, preceding.paths.map(imageAttachment), preceding.afterUserItemId));
        }
        const normalized = normalizeCodexUserText(sourceText);
        const imagePaths = codexUserImagePaths(entries);
        messages.push({
          role: "user",
          content: normalized.content,
          presentation: {
            executionTrace: { turnId: turn.id, segmentIndex },
            ...(item.isGoal === true ? { isGoal: true } : {}),
            ...(turn.completionDurationMs !== undefined ? { completionDurationMs: turn.completionDurationMs } : {}),
            ...(normalized.rawContent ? { rawContent: normalized.rawContent } : {}),
            ...(imagePaths.length > 0 ? {
              attachments: imagePaths.map((path) => imageAttachments?.get(path) ?? {
                type: "image" as const, name: basename(path), unavailable: true,
              }),
            } : {}),
          },
        });
        segmentIndex += 1;
      } else if (item.type === "contextCompaction") {
        messages.push(codexCompactionMessage(item.id, turn, segmentIndex - 1));
      } else if (item.id && questionHistory.has(item.id)) {
        messages.push(...questionHistory.get(item.id)!);
      } else if (planText) {
        messages.push({ role: "assistant", content: planText });
      } else {
        const notice = codexAsyncNoticeText(item);
        const text = notice || (isCodexCoreAgentMessage(item, turn.status, legacyFinalAgentMessage) ? item.text : "");
        if (typeof text !== "string" || !text.trim()) continue;
        const presentation = {
          ...codexAgentMessagePresentation(item, turn.id),
          ...(turn.status === "completed" && !notice ? { forkPoint: { turnId: turn.id } } : {}),
        };
        const message: Message = {
          role: "assistant",
          content: text,
          presentation,
        };
        messages.push(message);
        if (!notice) answer = message;
      }
    }
    const remaining = images.remaining();
    if (remaining.paths.length) {
      attachCodexGeneratedImages(messages, turn, answer, remaining.paths.map(imageAttachment), remaining.afterUserItemId);
    }
  }
  return messages;
}

export function codexGeneratedImageTimeline(turn: CodexTurn) {
  const remaining = new Map(turn.generatedImagePaths);
  let lastUserItemId: string | undefined;
  return {
    beforeInput(item: CodexItem) {
      const afterUserItemId = lastUserItemId;
      lastUserItemId = item.id;
      if (!afterUserItemId) return undefined;
      const paths = remaining.get(afterUserItemId);
      if (!paths) return undefined;
      remaining.delete(afterUserItemId);
      return { paths, afterUserItemId };
    },
    remaining() {
      return {
        paths: [...remaining.values()].flat(),
        afterUserItemId: remaining.size === 1 ? remaining.keys().next().value : undefined,
      };
    },
  };
}

function attachCodexGeneratedImages(
  messages: Message[],
  turn: CodexTurn,
  answer: Message | undefined,
  attachments: MessageAttachment[],
  afterUserItemId?: string,
): void {
  if (answer) {
    answer.presentation = { ...answer.presentation, attachments };
    return;
  }
  messages.push(codexGeneratedImageMessage(turn, attachments, afterUserItemId, true));
}

function codexGeneratedImageMessage(
  turn: CodexTurn,
  attachments: MessageAttachment[],
  afterUserItemId?: string,
  trailing = false,
): Message {
  return {
    role: "assistant",
    content: "",
    presentation: {
      nativeMessageId: `codex-generated-images:${turn.id}${afterUserItemId ? `:${afterUserItemId}` : ""}`,
      attachments,
      ...(trailing && turn.status === "completed" ? { forkPoint: { turnId: turn.id } } : {}),
    },
  };
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let result = "";
  let size = 0;
  for (const character of value) {
    const next = Buffer.byteLength(character, "utf8");
    if (size + next > Math.max(0, maxBytes - 3)) break;
    result += character;
    size += next;
  }
  return `${result}...`;
}

function boundedToolArguments(
  value: Record<string, unknown>,
  maxBytes: number,
): Record<string, unknown> {
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") <= maxBytes) return value;

  const bounded: Record<string, unknown> = { __truncated: true };
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      bounded[key] = truncateUtf8(entry, 512);
    } else if (typeof entry === "number" || typeof entry === "boolean" || entry === null) {
      bounded[key] = entry;
    } else if (key === "fileChangeSummary") {
      bounded[key] = entry;
    } else if (key === "changes" && Array.isArray(entry)) {
      bounded[key] = entry.slice(0, 20).map((change) => {
        const record = asRecord(change);
        return Object.fromEntries(
          ["path", "file_path", "kind", "status", "lineStats"].flatMap((field) => (
            field in record ? [[field, record[field]]] : []
          )),
        );
      });
    } else if (Array.isArray(entry)) {
      bounded[key] = `[${entry.length} items omitted]`;
    } else {
      bounded[key] = "[object omitted]";
    }
  }
  // Preserve compact counts even when many long paths exceed the trace budget.
  if (bounded.fileChangeSummary && Array.isArray(bounded.changes)) {
    while (bounded.changes.length && Buffer.byteLength(JSON.stringify(bounded), "utf8") > maxBytes) {
      bounded.changes.pop();
    }
  }
  const boundedSerialized = JSON.stringify(bounded);
  if (Buffer.byteLength(boundedSerialized, "utf8") <= maxBytes) return bounded;
  return {
    __truncated: true,
    preview: truncateUtf8(serialized, maxBytes - 64),
  };
}

function codexCompactionMessage(itemId: string | undefined, turn: CodexTurn, segmentIndex?: number): Message {
  // A goal continuation has no user item. Its commentary and tools are in
  // segment zero. A checkpoint before a real first input stays independent.
  const owner = segmentIndex === -1 && !turn.items.some(item => item.type === "userMessage")
    ? 0 : segmentIndex;
  return {
    role: "assistant",
    name: "__compaction_checkpoint__",
    content: JSON.stringify({ summary: "上下文已压缩" }),
    ...(itemId ? { historyId: `${CONTEXT_COMPACTION_PROGRESS_ID}:${itemId}` } : {}),
    ...(owner !== undefined && owner >= 0
      ? { presentation: { executionTrace: { turnId: turn.id, segmentIndex: owner } } } : {}),
  };
}

export async function codexTurnsToMessages(
  turns: CodexTurn[],
  options: CodexMessageConversionOptions = {},
): Promise<Message[]> {
  const messages: Message[] = [];
  const questionHistory = options.questionHistory ?? codexQuestionHistory(turns, options.nativeSessionId);
  for (const turn of turns) {
    let segmentIndex = -1;
    let answer: Message | undefined;
    const images = codexGeneratedImageTimeline(turn);
    const legacyFinalAgentMessage = codexLegacyFinalAgentMessage(turn);
    for (const item of turn.items ?? []) {
      const planText = codexPlanText(item);
      if (item.type === "contextCompaction") {
        messages.push(codexCompactionMessage(item.id, turn, options.toolResultMode ? segmentIndex : undefined));
        continue;
      }
      if (item.type === "userMessage") {
        const entries = item.content as Array<Record<string, unknown>> | undefined;
        const sourceText = codexUserMessageText(entries);
        if (sourceText) {
          answer = undefined;
          const preceding = images.beforeInput(item);
          if (preceding) {
            const attachments = await Promise.all(preceding.paths.map(loadCodexImageAttachment));
            messages.push(codexGeneratedImageMessage(turn, attachments, preceding.afterUserItemId));
          }
          segmentIndex += 1;
          const normalized = normalizeCodexUserText(sourceText);
          const imagePaths = codexUserImagePaths(entries);
          const attachments = await Promise.all(imagePaths.map(loadCodexImageAttachment));
          messages.push({
            role: "user",
            content: normalized.content,
            presentation: {
              executionTrace: { turnId: turn.id, segmentIndex },
              ...(item.isGoal === true ? { isGoal: true } : {}),
              ...(turn.completionDurationMs !== undefined ? { completionDurationMs: turn.completionDurationMs } : {}),
              ...(normalized.rawContent ? { rawContent: normalized.rawContent } : {}),
              ...(attachments.length > 0 ? { attachments } : {}),
            },
          });
        }
      } else if (item.id && questionHistory.has(item.id)) {
        messages.push(...questionHistory.get(item.id)!);
      } else if (planText) {
        messages.push({ role: "assistant", content: planText });
      } else if (item.type === "agentMessage") {
        const notice = codexAsyncNoticeText(item);
        // The core page owns the bubble. Keep only its position in a lazy
        // turn trace, without adding another row to the pagination skeleton.
        if (notice && item.id && options.noticeAnchors) {
          messages.push({
            role: "assistant", content: "",
            historyId: "codex-notice:" + codexTraceHistoryId(turn.id, "agent", item.id),
            presentation: { executionTrace: { turnId: turn.id, segmentIndex: Math.max(0, segmentIndex) } },
          });
          continue;
        }
        const text = notice || item.text;
        if (typeof text !== "string" || !text.trim()) continue;
        // Older runtimes can omit the structured questions. Keep their fallback
        // text out of an in-progress final answer.
        if (item.delivery === "async" && !notice && turn.status === "inProgress") continue;
        const nativePresentation = codexAgentMessagePresentation(item, turn.id);
        const presentation = nativePresentation?.agentMessagePhase === "commentary" && options.toolResultMode
          ? {
              ...nativePresentation,
              executionTrace: { turnId: turn.id, segmentIndex: Math.max(0, segmentIndex) },
            }
          : nativePresentation;
        const message: Message = {
          role: "assistant",
          content: text,
          ...(codexTraceHistoryId(turn.id, "agent", item.id) ? {
            historyId: codexTraceHistoryId(turn.id, "agent", item.id),
          } : {}),
          presentation: {
            ...presentation,
            ...(turn.status === "completed" && item.phase !== "commentary" && item.delivery !== "async" ? { forkPoint: { turnId: turn.id } } : {}),
          },
        };
        messages.push(message);
        if (isCodexCoreAgentMessage(item, turn.status, legacyFinalAgentMessage)) answer = message;
      } else if (item.type === "reasoning" && Array.isArray(item.summary)) {
        const reasoning = item.summary.flatMap((entry, sectionIndex) => (
          typeof entry === "string" && entry.trim()
            ? [{
                itemId: item.id ?? `reasoning-${sectionIndex}`,
                sectionIndex,
                text: options.reasoningMaxBytes
                  ? truncateUtf8(entry, options.reasoningMaxBytes)
                  : entry,
              }]
            : []
        ));
        if (reasoning.length > 0) {
          messages.push({
            role: "assistant",
            content: "",
            ...(codexTraceHistoryId(turn.id, "reasoning", item.id) ? {
              historyId: codexTraceHistoryId(turn.id, "reasoning", item.id),
            } : {}),
            presentation: {
              reasoning,
              ...(options.toolResultMode ? {
                executionTrace: { turnId: turn.id, segmentIndex: Math.max(0, segmentIndex) },
              } : {}),
            },
          });
        }
      } else {
        const toolCall = codexItemToToolCall(item);
        const convertedToolCall = toolCall && options.toolArgumentsMaxBytes
          ? { ...toolCall, arguments: boundedToolArguments(toolCall.arguments, options.toolArgumentsMaxBytes) }
          : toolCall;
        if (convertedToolCall) messages.push({
          role: "assistant",
          content: "",
          ...(codexTraceHistoryId(turn.id, "tool-call", item.id) ? {
            historyId: codexTraceHistoryId(turn.id, "tool-call", item.id),
          } : {}),
          ...(options.toolResultMode ? {
            presentation: {
              executionTrace: { turnId: turn.id, segmentIndex: Math.max(0, segmentIndex) },
            },
          } : {}),
          toolCalls: [convertedToolCall],
        });
        const result = codexItemToToolResult(item);
        if (result && item.type !== "imageView" && options.toolResultMode === "lazy" && options.revision && item.id) {
          messages.push({
            role: "tool",
            content: "",
            historyId: codexTraceHistoryId(turn.id, "tool-result", item.id),
            toolCallId: result.toolCallId,
            name: toolCall?.name,
            toolResultRef: {
              turnId: turn.id,
              itemId: item.id,
              revision: options.revision,
              byteSize: Buffer.byteLength(result.content, "utf8"),
              ...(result.isError === undefined ? {} : { isError: result.isError }),
            },
          });
        } else if (result) {
          messages.push({
            role: "tool",
            content: result.content,
            ...(codexTraceHistoryId(turn.id, "tool-result", item.id) ? {
              historyId: codexTraceHistoryId(turn.id, "tool-result", item.id),
            } : {}),
            toolCallId: result.toolCallId,
            name: toolCall?.name,
            ...(result.isError ? { isError: true } : {}),
          });
        }
      }
    }
    const remaining = images.remaining();
    if (remaining.paths.length) {
      const attachments = await Promise.all(remaining.paths.map(loadCodexImageAttachment));
      attachCodexGeneratedImages(messages, turn, answer, attachments, remaining.afterUserItemId);
    }
  }
  return messages;
}

export function isCodexExecutionMessage(message: Message): boolean {
  return message.role === "tool"
    || (message.role === "assistant" && Boolean(
      message.historyId?.startsWith("codex-notice:")
      || message.toolCalls?.length
      || message.presentation?.reasoning?.length
      || message.presentation?.agentMessagePhase === "commentary"
      || (message.name === "__compaction_checkpoint__" && message.presentation?.executionTrace),
    ));
}

export function codexLegacyFinalAgentMessage(turn: CodexTurn): CodexItem | undefined {
  if (turn.status !== "completed" || turn.items.some((item) => item.phase === "final_answer" && item.delivery !== "async")) {
    return undefined;
  }
  for (let index = turn.items.length - 1; index >= 0; index -= 1) {
    const item = turn.items[index];
    if (
      item.type === "agentMessage"
      && item.delivery !== "async"
      && item.phase !== "commentary"
      && typeof item.text === "string"
      && item.text.trim()
    ) return item;
  }
  return undefined;
}

export function isCodexCoreAgentMessage(
  item: CodexItem,
  turnStatus: string,
  legacyFinalAgentMessage?: CodexItem,
): boolean {
  if (item.type !== "agentMessage" || item.phase === "commentary" || item.delivery === "async") return false;
  if (item.phase === "final_answer") return true;
  // Summary items from a running Codex turn can omit `phase` even when the
  // latest agent message is commentary. Completed legacy turns may use only
  // their last unphased agent message as the final-answer compatibility item.
  return turnStatus === "completed" && item === legacyFinalAgentMessage;
}

function codexAgentMessagePresentation(
  item: CodexItem,
  turnId: string,
): Message["presentation"] | undefined {
  const phase = item.delivery === "async"
    ? codexAsyncNoticeText(item) ? undefined : "commentary"
    : codexAgentMessagePhase(item.phase);
  const nativeMessageId = codexTraceHistoryId(turnId, "agent", item.id);
  if (!phase && !nativeMessageId) return undefined;
  return {
    ...(phase ? { agentMessagePhase: phase } : {}),
    ...(nativeMessageId ? { nativeMessageId } : {}),
  };
}

export function codexAgentMessagePhase(value: unknown): "commentary" | "final_answer" | undefined {
  return value === "commentary" || value === "final_answer" ? value : undefined;
}

export function mergeCodexRolloutCommentary(
  items: CodexItem[],
  snapshot: CodexRolloutCommentarySnapshot,
  timelineItems: CodexItem[],
): CodexItem[] {
  if (snapshot.commentary.length === 0 && timelineItems.length === 0) return items;
  const order = new Map(snapshot.itemOrder.map((itemId, index) => [itemId, index]));
  const merged = [...items];
  const existingIds = new Set(merged.flatMap((item) => typeof item.id === "string" ? [item.id] : []));
  for (const item of timelineItems) {
    if (item.id && order.has(item.id) && !existingIds.has(item.id)) merged.push(item);
  }
  if (merged.length === items.length && snapshot.commentary.length === 0) return items;
  for (const commentary of snapshot.commentary) {
    if (commentary.itemId && existingIds.has(commentary.itemId)) {
      const existingIndex = merged.findIndex((item) => item.id === commentary.itemId);
      const existing = merged[existingIndex];
      if (existing?.type === "agentMessage") {
        merged[existingIndex] = {
          ...existing,
          text: commentary.text,
          phase: "commentary",
        };
      }
      continue;
    }
    merged.push({
      type: "agentMessage",
      ...(commentary.itemId ? { id: commentary.itemId } : {}),
      text: commentary.text,
      phase: "commentary",
    });
    if (commentary.itemId) existingIds.add(commentary.itemId);
  }
  return merged
    .map((item, index) => ({ item, index }))
    .sort((left, right) => {
      const leftOrder = left.item.id ? order.get(left.item.id) : undefined;
      const rightOrder = right.item.id ? order.get(right.item.id) : undefined;
      if (leftOrder === undefined && rightOrder === undefined) return left.index - right.index;
      if (leftOrder === undefined) return 1;
      if (rightOrder === undefined) return -1;
      return leftOrder - rightOrder;
    })
    .map(({ item }) => item);
}
