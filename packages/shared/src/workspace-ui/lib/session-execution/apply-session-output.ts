import type { AgentType } from "@agent/core/browser";
import type { RuntimeProgress } from "@agent/core";
import type { AgentStore, StreamEvent } from "../../stores/agentStore";
import { applyNativeLiveMessage } from "../chat/native-live-message";
import { CONTEXT_COMPACTION_PROGRESS_ID } from "./native-runtime-progress";

type OutputActions = Pick<ReturnType<AgentStore["getState"]>,
  "getMessagesForSession" | "setMessages" | "applyCodexExecutionEvent" | "updateMessage" |
  "addMessage" | "appendText" | "applyReasoningSummary" | "applyRuntimeProgress" | "applyNativeSubagentActivity"
>;

/** Apply an event to its owning session. Only the view decides whether to display activity. */
export function applySessionOutput(
  event: StreamEvent,
  eventSid: string | undefined,
  agentType: AgentType | undefined,
  actions: OutputActions,
): "thinking" | "tools" | undefined {
  const {
    getMessagesForSession, setMessages, applyCodexExecutionEvent, updateMessage, addMessage,
    appendText, applyReasoningSummary, applyRuntimeProgress, applyNativeSubagentActivity,
  } = actions;
  switch (event.type) {
    case "text_chunk":
      if (event.text) {
        const native = eventSid && agentType !== "codex" && (event.nativeMessageId || agentType === "copilot")
          ? applyNativeLiveMessage(getMessagesForSession(eventSid), { type: "text_chunk", text: event.text, turnId: event.turnId, itemId: event.itemId, nativeMessageId: event.nativeMessageId, nativeParentMessageId: event.nativeParentMessageId, nativeTextOffset: event.nativeTextOffset })
          : null;
        if (native) setMessages(native, eventSid);
        else if (
          eventSid
          && event.turnId
          && (event.messagePhase === "commentary" || ((event.isAsyncNotice || event.messagePhase === "final_answer") && event.itemId))
          && agentType === "codex"
        ) {
          applyCodexExecutionEvent(event.turnId, {
            type: "text_chunk",
            text: event.text,
            turnId: event.turnId,
            itemId: event.itemId,
            messagePhase: event.messagePhase,
            isAsyncNotice: event.isAsyncNotice,
          }, eventSid);
        } else {
          if (eventSid && event.turnId && event.itemId && agentType === "codex") {
            const id = `codex-trace:${event.turnId}:agent:${event.itemId}`;
            const current = getMessagesForSession(eventSid);
            const existing = current.find(message => message.id === id);
            const inTrace = !event.messagePhase && current.some(message => message.executionTrace?.liveMessages?.some(item => item.id === id));
            if (inTrace) {
              applyCodexExecutionEvent(event.turnId, { type: "text_chunk", text: event.text, turnId: event.turnId, itemId: event.itemId, messagePhase: "commentary" }, eventSid);
            } else if (existing) {
              // A replay can arrive after history has restored the complete item.
              if (existing.presentation?.nativeMessageId !== id) {
                updateMessage(id, message => ({ ...message, content: message.content + event.text }), eventSid);
              }
            } else {
              addMessage({
                id, role: "assistant", content: event.text, timestamp: Date.now(),
                ...(event.messagePhase ? { presentation: { agentMessagePhase: event.messagePhase } } : {}),
              }, eventSid);
            }
          } else {
            appendText(event.text, eventSid);
          }
        }
        return "thinking";
      }
      break;
    case "reasoning_summary_delta":
      if (
        typeof event.itemId === "string"
        && Number.isSafeInteger(event.sectionIndex)
        && typeof event.delta === "string"
      ) {
        const reasoningEvent = {
          type: "reasoning_summary_delta",
          itemId: event.itemId,
          sectionIndex: event.sectionIndex!,
          delta: event.delta,
          ...(event.turnId ? { turnId: event.turnId } : {}),
          nativeMessageId: event.nativeMessageId, nativeParentMessageId: event.nativeParentMessageId, nativeTextOffset: event.nativeTextOffset,
        } as const;
        const native = eventSid && (event.nativeMessageId || agentType === "copilot")
          ? applyNativeLiveMessage(getMessagesForSession(eventSid), reasoningEvent)
          : null;
        if (native) setMessages(native, eventSid);
        else if (eventSid && event.turnId && agentType === "codex") {
          applyCodexExecutionEvent(event.turnId, reasoningEvent, eventSid);
        } else {
          applyReasoningSummary(reasoningEvent, eventSid);
        }
        return "thinking";
      }
      break;
    case "runtime_progress":
      if (
        typeof event.progressId === "string"
        && typeof event.label === "string"
        && ["thinking", "tool", "retry", "status"].includes(event.phase ?? "")
      ) {
        const progress: RuntimeProgress = {
          progressId: event.progressId,
          ...(event.kind === "background-job" ? { kind: event.kind } : {}),
          phase: event.phase!,
          label: event.label,
          ...(event.detail === undefined ? {} : { detail: event.detail }),
          ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
          ...(event.elapsedSeconds === undefined ? {} : { elapsedSeconds: event.elapsedSeconds }),
          ...(event.current === undefined ? {} : { current: event.current }),
          ...(event.total === undefined ? {} : { total: event.total }),
          ...(event.output === undefined ? {} : { output: event.output }),
          ...(["running", "stopping", "completed", "killed", "failed"].includes(event.status ?? "")
            ? { status: event.status as RuntimeProgress["status"] } : {}),
          ...(event.startedAt === undefined ? {} : { startedAt: event.startedAt }),
        };
        applyRuntimeProgress(progress, eventSid);
        if (eventSid && progress.progressId === CONTEXT_COMPACTION_PROGRESS_ID
          && progress.status === "completed" && event.itemId && agentType === "codex") {
          const id = `${progress.progressId}:${event.itemId}`;
          if (event.turnId) {
            applyCodexExecutionEvent(event.turnId, {
              type: "compaction_completed", itemId: event.itemId, label: progress.label,
            }, eventSid);
          } else if (!getMessagesForSession(eventSid).some(message => message.id === id)) {
            addMessage({
              id,
              role: "assistant",
              name: "__compaction_checkpoint__",
              content: progress.label,
              isCompactionSummary: true,
              timestamp: Date.now(),
            }, eventSid);
          }
        }
        return progress.phase === "tool" ? "tools" : "thinking";
      }
      break;
    case "native_subagent_update":
      if (event.activity?.parentToolCallId) {
        applyNativeSubagentActivity(event.activity, eventSid);
        if (event.activity.status === "running") return "tools";
      }
      break;
  }
  return undefined;
}
