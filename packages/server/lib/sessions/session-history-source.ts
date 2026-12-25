import { isInternalGoalMessage, paginateSessionHistory, SessionFileChangeCache, type AgentEvent, type Message, type MessagePresentation, type Session, type SessionHistoryQuery } from "@agent/core";
import { isCustomerAgentDispatchTool, readCustomerAgentDispatchResult } from "@agent/shared/contracts/customer-agent-dispatch";

type QuestionStatus = NonNullable<MessagePresentation["question"]>["status"];

// Execution and history can be bundled as separate Next.js route modules.
const shared = globalThis as typeof globalThis & { __customerAgentFileChanges?: SessionFileChangeCache };
export const customerAgentFileChanges = shared.__customerAgentFileChanges ??= new SessionFileChangeCache();

export function isVisibleCustomerAgentHistoryMessage(message: Message): boolean {
  return message.name !== "__mailbox__" && !isInternalGoalMessage(message);
}

export function customerAgentHistoryMessages(
  session: Session,
  run?: { eventStart: number; runId: string; running: boolean } | null,
  pendingQuestionIds?: ReadonlySet<string>,
): Message[] {
  const committed = (!session.messages?.length && !run && session.events?.length
    ? rebuildMessagesFromEvents(session.events)
    : session.messages)?.filter(isVisibleCustomerAgentHistoryMessage) ?? [];
  const messages = run ? [...committed, ...rebuildMessagesFromEvents(session.events.slice(run.eventStart), {
    runId: run.runId,
    isStreaming: run.running,
    pendingQuestionIds,
  })] : committed;
  return orderSteeredInputs(messages, run);
}

// Do not change the append-only mailbox read by AgentLoop. Resolve positions
// before pagination so the latest page and query index agree with full history.
function orderSteeredInputs(messages: Message[], run?: { runId: string; eventStart: number } | null): Message[] {
  if (!messages.some(message => message.presentation?.steeringPosition)) return messages;
  const ordered: Message[] = [];
  const pending: Array<{ message: Message; after: number }> = [];
  let output = 0;
  for (const message of messages) {
    const position = message.role === "user" && message.name === "__steer__" && message.presentation?.steeringPosition;
    if (position) {
      // Sequential agents share a run ID but commit separate event fragments.
      const previous = pending[0]?.message.presentation?.steeringPosition;
      if (previous && (previous.eventStart !== position.eventStart || previous.runId !== position.runId)) {
        for (const entry of pending) ordered.push(entry.message);
        pending.length = 0;
        output = 0;
      }
      const live = position.runId === run?.runId && position.eventStart === run.eventStart;
      pending.push({ message, after: live ? position.live : position.committed });
      continue;
    }
    // Tool results travel with their calls. A guide received while a tool was
    // running must not separate the two, even when loading only the last page.
    while (pending.length && (message.role === "user" || (message.role !== "tool" && output >= pending[0].after))) {
      ordered.push(pending.shift()!.message);
    }
    ordered.push(message);
    output = pending.length ? output + 1 : 0;
  }
  for (const entry of pending) ordered.push(entry.message);
  return ordered;
}

export function paginateCustomerAgentHistory(messages: Message[], events: AgentEvent[], query: SessionHistoryQuery) {
  const page = paginateSessionHistory(messages, events, query);
  const dispatchIds = new Set(page.messages.flatMap(message =>
    (message.toolCalls ?? []).filter(call => isCustomerAgentDispatchTool(call.name)).map(call => call.id)));
  if (!dispatchIds.size) return page;

  const children = new Set<string>();
  for (const message of page.messages) {
    if (message.role !== "tool" || !message.toolCallId || !dispatchIds.has(message.toolCallId)) continue;
    const receipt = readCustomerAgentDispatchResult(message.content);
    if (receipt) children.add(receipt.subSessionId);
  }
  for (const event of page.events) {
    if (event.type !== "tool_result" || !dispatchIds.has(event.result.toolCallId)) continue;
    const receipt = readCustomerAgentDispatchResult(event.result.content);
    if (receipt) children.add(receipt.subSessionId);
  }
  for (const event of events) {
    if (event.type !== "agent_done" || !children.has(event.subSessionId)) continue;
    const { type, agentName, subSessionId, status } = event;
    page.events.push({ type, agentName, subSessionId, status });
  }
  return page;
}

export function resolvedSessionQuestions(events: readonly AgentEvent[]): Map<string, QuestionStatus> {
  const resolutions = new Map<string, QuestionStatus>();
  for (const event of events) {
    if (event.type === "approval_resolved") {
      resolutions.set(event.questionId, event.resolvedQuestion?.status === "cancelled" ? "cancelled" : "answered");
    }
  }
  return resolutions;
}

export function sessionQuestionMessage(
  event: Extract<AgentEvent, { type: "ask_user" }>,
  status: QuestionStatus,
): Message {
  return {
    role: "assistant",
    content: "",
    presentation: {
      question: {
        questionId: event.questionId,
        question: event.question ?? "",
        options: event.options ?? [],
        fields: event.fields,
        multiSelect: event.multiSelect ?? false,
        cancellable: event.cancellable,
        allowFreeText: event.allowFreeText,
        ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
        status,
        ...(status === "answered" ? { answer: "已处理" } : {}),
      },
    },
  };
}

type RebuiltMessage = Message & { id: string; timestamp: number; isStreaming?: boolean };

export function rebuildMessagesFromEvents(
  events: AgentEvent[],
  options: { runId?: string; isStreaming?: boolean; pendingQuestionIds?: ReadonlySet<string> } = {},
) {
  const messages: RebuiltMessage[] = [];
  let streamingAssistant: RebuiltMessage | null = null;
  const resolutions = resolvedSessionQuestions(events);
  let messageIndex = 0;
  const nextId = () => `${options.runId ?? "event-history"}:${messageIndex++}`;

  for (const event of events) {
    if (event.type === "text_chunk") {
      if (!streamingAssistant) {
        streamingAssistant = {
          id: nextId(),
          role: "assistant",
          content: "",
          isStreaming: options.isStreaming ?? true,
          timestamp: Date.now(),
        };
        messages.push(streamingAssistant);
      }
      streamingAssistant.content = `${streamingAssistant.content ?? ""}${event.text ?? ""}`;
      continue;
    }
    if (event.type === "tool_call" && event.toolCall) {
      if (streamingAssistant) {
        streamingAssistant.toolCalls = [event.toolCall];
        streamingAssistant.isStreaming = false;
      } else {
        messages.push({
          id: nextId(),
          role: "assistant",
          content: "",
          toolCalls: [event.toolCall],
          isStreaming: false,
          timestamp: Date.now(),
        });
      }
      streamingAssistant = null;
      continue;
    }
    if (event.type === "tool_result" && event.result) {
      const result = event.result;
      messages.push({
        id: nextId(),
        role: "tool",
        content: result.content ?? "",
        toolCallId: result.toolCallId,
        timestamp: Date.now(),
      });
      continue;
    }
    if (event.type === "ask_user") {
      const status = resolutions.get(event.questionId)
        ?? (options.pendingQuestionIds?.has(event.questionId) ? "pending" : "cancelled");
      messages.push({
        ...sessionQuestionMessage(event, status),
        id: nextId(),
        timestamp: Date.now(),
      });
      continue;
    }
    if (event.type === "done" && typeof event.finalText === "string") {
      if (streamingAssistant) {
        streamingAssistant.content = event.finalText;
        streamingAssistant.isStreaming = false;
      } else if (event.finalText.trim()) {
        messages.push({
          id: nextId(),
          role: "assistant",
          content: event.finalText,
          timestamp: Date.now(),
        });
      }
      streamingAssistant = null;
    }
  }
  return messages;
}
