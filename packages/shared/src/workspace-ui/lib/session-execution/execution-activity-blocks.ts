import type { ChatMessage } from "../../stores/agentStore";
import type { ChatToolCall } from "../messages/tool-call-groups";
import { toolPhrase } from "../messages/tool-call-presentation";

export function executionSummaryPreview(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const heading = lines.findLast((line) => /^(?:#{1,6}\s|\*\*[^*]+\*\*$)/.test(line));
  const paragraph = text.trim().split(/\r?\n\s*\r?\n/).at(-1)?.split(/\r?\n/)[0]?.trim();
  return (heading ?? paragraph ?? "")
    .replace(/^#{1,6}\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

function reasoningPreview(message: ChatMessage): string | undefined {
  const sections = message.presentation?.reasoning;
  if (!sections?.length) return undefined;
  const last = [...sections].sort((a, b) => b.sectionIndex - a.sectionIndex)
    .find((section) => section.text.trim());
  return last ? executionSummaryPreview(last.text) || undefined : undefined;
}

export function latestExecutionSummary(messages: readonly ChatMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const preview = reasoningPreview(messages[index]);
    if (preview) return preview;
  }
  return undefined;
}

export type ExecutionActivityRow =
  | { kind: "notice"; id: string }
  | { kind: "commentary"; id: string; content: string }
  | { kind: "reasoning"; id: string; summary: string }
  | { kind: "computer-completed"; id: string; title: string }
  | { kind: "compaction"; id: string }
  | { kind: "activity"; id: string; summary: string; toolCalls: ChatToolCall[] };

function computerCompletionTitle(content: string): string | undefined {
  const title = /^::browser-complete\{title=("(?:[^"\\\r\n]|\\[^\r\n])+")\}$/.exec(content)?.[1];
  if (!title) return;
  try {
    const decoded = (JSON.parse(title) as string).trim();
    if (decoded) return decoded;
  } catch { /* Keep malformed markers visible as text. */ }
}

/** Fold mixed operations between visible paragraphs without rewriting native history. */
export function executionActivityRows(
  messages: readonly ChatMessage[], showLiveReasoning = false, notices?: ReadonlyMap<string, unknown>,
): ExecutionActivityRow[] {
  const rows: ExecutionActivityRow[] = [];
  let pending: Extract<ExecutionActivityRow, { kind: "activity" }> | undefined;
  let unshownReasoning: Extract<ExecutionActivityRow, { kind: "reasoning" }> | undefined;
  let summary: string | undefined;
  let scope: string | undefined;
  const flush = () => {
    if (pending) rows.push({ ...pending, summary: pending.summary
      || [...new Set(pending.toolCalls.map((tool) => toolPhrase(tool.name)?.done ?? "调用了工具"))].join("、") });
    pending = undefined;
  };
  for (const message of messages) {
    if (notices?.has(message.id)) {
      flush();
      summary = undefined;
      unshownReasoning = undefined;
      rows.push({ kind: "notice", id: message.id });
      continue;
    }
    const owner = message.presentation?.executionTrace;
    const nextScope = owner ? JSON.stringify([owner.turnId, owner.segmentIndex ?? 0]) : undefined;
    const boundary = message.role !== "assistant" || message.askUser || message.widget || message.isCompactionSummary
      || message.images?.length || message.presentation?.attachments?.length || message.agentName;
    if (boundary || (scope !== undefined && nextScope !== undefined && nextScope !== scope)) {
      flush();
      unshownReasoning = undefined;
      summary = undefined;
      scope = nextScope;
      if (boundary) {
        if (message.isCompactionSummary) rows.push({ kind: "compaction", id: message.id });
        continue;
      }
    }
    if (nextScope !== undefined) scope = nextScope;
    const preview = reasoningPreview(message);
    if (showLiveReasoning && preview && !message.toolCalls?.length && !pending) {
      unshownReasoning = { kind: "reasoning", id: message.id, summary: preview };
    }
    if (message.presentation?.agentMessagePhase === "commentary" && message.content.trim()) {
      const hadActivity = pending !== undefined;
      flush();
      // Persisted thinking can precede the paragraph introducing its tools.
      // Keep it for those tools, but never reuse a finished block's summary.
      if (hadActivity) summary = undefined;
      // A native assistant message may carry both its earlier thinking and
      // the answer now streaming. Keep that thinking before the text.
      if (unshownReasoning) rows.push(unshownReasoning);
      unshownReasoning = undefined;
      const content = message.content.trim();
      const title = computerCompletionTitle(content);
      rows.push(title
        ? { kind: "computer-completed", id: message.id, title }
        : { kind: "commentary", id: message.id, content });
    }
    if (preview) {
      summary = preview;
      if (pending) pending.summary = preview;
    }
    if (message.toolCalls?.length) {
      unshownReasoning = undefined;
      pending ??= { kind: "activity", id: message.toolCalls[0].id,
        summary: summary || "", toolCalls: [] };
      pending.toolCalls.push(...message.toolCalls);
    }
  }
  flush();
  if (unshownReasoning) rows.push(unshownReasoning);
  return rows;
}
