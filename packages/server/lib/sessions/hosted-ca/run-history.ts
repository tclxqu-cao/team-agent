import {
  createRunResult, CUSTOMER_AGENT_ACTIVE_RUN_KEY, mergeReasoningSummaryDelta, normalizeTokenUsage,
  readCustomerAgentRunMarker, type AgentEvent, type CustomerAgentRunMarker, type ISessionStore,
  type Message, type MessageAttachment, type RunResult, type RunTerminalEvent, type Session,
  type SQLiteSessionRunStore,
} from "@agent/core";
import { rebuildMessagesFromEvents, resolvedSessionQuestions, sessionQuestionMessage } from "../session-history-source";

const IMAGE_FILE_EXTENSIONS: Record<string, string> = {
  jpeg: "jpg",
  png: "png",
  gif: "gif",
  webp: "webp",
};

export function sentImagePresentation(images?: readonly string[]): Message["presentation"] | undefined {
  const attachments: MessageAttachment[] = [];
  for (const [index, dataUrl] of (images ?? []).entries()) {
    const match = /^data:image\/(jpeg|png|gif|webp);base64,/i.exec(dataUrl);
    if (!match) continue;
    attachments.push({
      type: "image",
      name: `image-${index + 1}.${IMAGE_FILE_EXTENSIONS[match[1].toLowerCase()]}`,
      dataUrl,
    });
  }
  return attachments.length > 0 ? { attachments } : undefined;
}

function projectMessagesFromEvents(events: AgentEvent[]): Message[] {
  const messages: Message[] = [];
  let streamingAssistant: Message | null = null;
  const toolCallNames = new Map<string, string>();
  const questionResolutions = resolvedSessionQuestions(events);
  let runResult: RunResult | undefined;
  const ephemeralSkillCallIds = new Set(events.flatMap((event) =>
    event.type === "tool_result" && event.result.metadata?.ephemeralSkillContext === true
      ? [event.result.toolCallId]
      : [],
  ));

  for (const event of events) {
    if (event.type === "reasoning_summary_delta") {
      if (!streamingAssistant) {
        streamingAssistant = { role: "assistant", content: "" };
        messages.push(streamingAssistant);
      }
      streamingAssistant.presentation = {
        ...streamingAssistant.presentation,
        reasoning: mergeReasoningSummaryDelta(streamingAssistant.presentation?.reasoning, event),
      };
      continue;
    }

    if (event.type === "text_chunk") {
      if (!streamingAssistant) {
        streamingAssistant = { role: "assistant", content: "" };
        messages.push(streamingAssistant);
      }
      streamingAssistant.content += event.text;
      continue;
    }

    if (event.type === "tool_call") {
      toolCallNames.set(event.toolCall.id, event.toolCall.name);
      if (ephemeralSkillCallIds.has(event.toolCall.id)) continue;
      if (streamingAssistant && !streamingAssistant.toolCalls) {
        streamingAssistant.toolCalls = [event.toolCall];
      } else {
        messages.push({ role: "assistant", content: "", toolCalls: [event.toolCall] });
      }
      streamingAssistant = null;
      continue;
    }

    if (event.type === "tool_result") {
      if (event.result.metadata?.ephemeralSkillContext === true) continue;
      messages.push({
        role: "tool",
        content: event.result.content,
        toolCallId: event.result.toolCallId,
        name: toolCallNames.get(event.result.toolCallId),
        ...(event.result.isError ? { isError: true } : {}),
      });
      continue;
    }

    if (event.type === "ask_user") {
      messages.push(sessionQuestionMessage(event, questionResolutions.get(event.questionId) ?? "cancelled"));
      streamingAssistant = null;
      continue;
    }

    if (event.type === "done" || event.type === "error" || event.type === "turn_aborted") {
      runResult ??= event.result;
    }

    if (event.type === "done") {
      const completionDurationMs = typeof event.durationMs === "number"
        && Number.isFinite(event.durationMs)
        && event.durationMs >= 0
        ? event.durationMs
        : undefined;
      if (!streamingAssistant && event.finalText?.trim()) {
        streamingAssistant = { role: "assistant", content: event.finalText };
        messages.push(streamingAssistant);
      }
      if (streamingAssistant) {
        streamingAssistant.content = event.finalText || streamingAssistant.content;
        if (completionDurationMs !== undefined || event.composerTurnId) {
          streamingAssistant.presentation = {
            ...streamingAssistant.presentation,
            ...(completionDurationMs !== undefined ? { completionDurationMs } : {}),
            ...(event.composerTurnId ? { composerTurnId: event.composerTurnId } : {}),
          };
        }
      }
      streamingAssistant = null;
    }
  }

  if (runResult) {
    const target = [...messages].reverse().find((message) => message.role === "assistant"
      && message.content.trim() && !message.toolCalls?.length && message.presentation?.agentMessagePhase !== "commentary");
    if (target) target.presentation = { ...target.presentation, runResult };
  }
  return messages;
}

export function decorateTerminal(
  event: RunTerminalEvent,
  marker: CustomerAgentRunMarker,
  options: { cancelled?: boolean; partialUsage?: boolean; result?: RunResult } = {},
): RunTerminalEvent {
  const reportedUsage = normalizeTokenUsage(event.usage ?? event.result?.usage);
  const usage = reportedUsage && options.partialUsage ? { ...reportedUsage, coverage: "partial" as const } : reportedUsage;
  const result = options.result ?? createRunResult({ ...event, usage }, {
    runId: marker.runId,
    durationMs: Math.max(0, Date.now() - Date.parse(marker.startedAt)),
    cancelled: options.cancelled,
  });
  return { ...event, durationMs: result.durationMs, usage: result.usage, result };
}

export class HostedCaRunHistory {
  constructor(
    private readonly sessions: Pick<ISessionStore, "get">,
    private readonly store: SQLiteSessionRunStore,
  ) {}

  async steeringPresentation(sessionId: string, runId: string): Promise<Message["presentation"]> {
    const session = await this.sessions.get(sessionId);
    if (!session) return;
    const marker = readCustomerAgentRunMarker(session.metadata);
    if (marker?.runId !== runId) return;
    const events = session.events.slice(marker.eventStart);
    // Live history and final history differ for ephemeral tools and reasoning.
    // Count rows in each projection without saving any content from the events.
    return { steeringPosition: {
      runId, eventStart: marker.eventStart,
      live: rebuildMessagesFromEvents(events).length,
      committed: projectMessagesFromEvents(events).length,
    } };
  }

  async commitRun(
    sessionId: string,
    marker: CustomerAgentRunMarker,
    status: Session["status"],
  ): Promise<void> {
    const stored = await this.sessions.get(sessionId);
    if (!stored) return;
    const currentMarker = readCustomerAgentRunMarker(stored.metadata);
    if (!currentMarker || currentMarker.runId !== marker.runId) return;

    const metadata = { ...stored.metadata };
    delete metadata[CUSTOMER_AGENT_ACTIVE_RUN_KEY];
    const events = stored.events.slice(marker.eventStart);
    const terminal = events.find((event): event is RunTerminalEvent =>
      (event.type === "done" || event.type === "error" || event.type === "turn_aborted") && !!event.result,
    );
    const result = terminal?.result;
    if (result) {
      metadata.lastRunResult = result;
      status = result.status === "completed" ? "completed" : result.status === "cancelled" ? "aborted" : "failed";
    }
    const projected = projectMessagesFromEvents(events);
    await this.store.appendMessagesAndUpdate(sessionId, projected, { status, metadata },
      result && !projected.some((message) => message.presentation?.runResult)
        ? { result, messageIndex: marker.messageStart }
        : undefined);
  }
}
