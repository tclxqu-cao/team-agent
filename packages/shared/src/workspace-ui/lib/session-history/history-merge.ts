import type { ChatMessage } from "../../stores/agentStore";
import { insertNativeMessage } from "../chat/native-live-message";
import { mergeRunResultPresentation } from "../session-execution/run-result";
import { codexReplyTurnId } from "../session-execution/codex-execution-trace";
import { CONTEXT_COMPACTION_PROGRESS_ID } from "../session-execution/native-runtime-progress";
import { CA_STEERING_MESSAGE_NAME } from "./history-detail.js";

export function mergeCodexCompactionMarkers(current: ChatMessage[], refreshed: ChatMessage[]): ChatMessage[] {
  const markers = refreshed.flatMap((message, index) => (
    message.isCompactionSummary && message.id.startsWith(`${CONTEXT_COMPACTION_PROGRESS_ID}:`)
      ? [{ message, index }] : []
  ));
  if (markers.length === 0) return current;

  const markerIds = new Set(markers.map(({ message }) => message.id));
  const merged = current.filter((message) => !markerIds.has(message.id));
  const findAnchor = (anchor: ChatMessage) => merged.findIndex((message) => {
    if (message.id === anchor.id) return true;
    const segment = anchor.presentation?.executionTrace;
    const currentSegment = message.presentation?.executionTrace;
    return anchor.role === "user" && message.role === "user" && Boolean(segment && currentSegment
      && segment.turnId === currentSegment.turnId && (segment.segmentIndex ?? 0) === (currentSegment.segmentIndex ?? 0));
  });
  for (const { message, index } of markers) {
    const next = refreshed.slice(index + 1).find((entry) => findAnchor(entry) >= 0);
    const previous = next ? undefined : refreshed.slice(0, index).reverse().find((entry) => findAnchor(entry) >= 0);
    const queueStart = merged.findIndex((entry) => entry.isQueued);
    const position = next ? findAnchor(next) : previous ? findAnchor(previous) + 1
      : queueStart < 0 ? merged.length : queueStart;
    merged.splice(position, 0, message);
  }
  return merged;
}

export function removeMisplacedCodexAnswers(current: ChatMessage[], refreshed: ChatMessage[]): ChatMessage[] {
  const answerOwners = new Map<string, ChatMessage>();
  let owner: ChatMessage | undefined;
  for (const message of refreshed) {
    if (message.role === "user" && !message.isCompactionSummary) owner = message;
    const nativeId = message.presentation?.nativeMessageId;
    if (owner && nativeId && isCoreAssistantMessage(message)) answerOwners.set(nativeId, owner);
  }
  if (answerOwners.size === 0) return current;

  owner = undefined;
  return current.filter((message) => {
    if (message.role === "user" && !message.isQueued && !message.isCompactionSummary) owner = message;
    const expected = answerOwners.get(message.id);
    if (!expected) return true;
    if (!owner) return false;
    const segment = owner.presentation?.executionTrace;
    const expectedSegment = expected.presentation?.executionTrace;
    return segment && expectedSegment
      ? segment.turnId === expectedSegment.turnId && (segment.segmentIndex ?? 0) === (expectedSegment.segmentIndex ?? 0)
      : sessionHistoryUserBoundaryKey(owner) === sessionHistoryUserBoundaryKey(expected);
  });
}

export function mergeCoreSessionHistory(
  current: ChatMessage[],
  refreshed: ChatMessage[],
): ChatMessage[] {
  if (refreshed.length === 0) return current;
  if (current.length === 0) return refreshed;

  let currentHistory = current.filter((message) => !message.isQueued);
  const queued = current.filter((message) => message.isQueued);
  const refreshedTurnStart = refreshed.findLastIndex((message) => (
    message.role === "user" && !message.isCompactionSummary
  ));
  if (refreshedTurnStart < 0) {
    // A whole page can consist of autonomous goal replies and checkpoints.
    // Match those replies by native identity, including a streamed partial.
    const replies = refreshed.filter(row => row.presentation?.nativeMessageId && codexReplyTurnId(row));
    if (!replies.length) return current;
    let position = currentHistory.length;
    for (const reply of replies.reverse()) {
      const existing = currentHistory.findIndex(row => row.id === reply.id);
      if (existing >= 0) {
        currentHistory[existing] = { ...reply, timestamp: currentHistory[existing].timestamp };
        position = existing;
      } else {
        currentHistory.splice(position, 0, reply);
      }
    }
    return [...currentHistory, ...queued];
  }

  const refreshedUser = refreshed[refreshedTurnStart];
  const refreshedSegment = refreshedUser.presentation?.executionTrace;
  const persistedUserIndex = currentHistory.findIndex((message) => {
    if (message.role !== "user") return false;
    const segment = message.presentation?.executionTrace;
    return refreshedSegment && segment
      ? segment.turnId === refreshedSegment.turnId
        && (segment.segmentIndex ?? 0) === (refreshedSegment.segmentIndex ?? 0)
      : message.id === refreshedUser.id;
  });
  let currentTurnStart = persistedUserIndex >= 0 ? persistedUserIndex : currentHistory.findLastIndex((message) => (
    message.role === "user"
    && !message.isCompactionSummary
    && !(refreshedSegment && message.presentation?.executionTrace)
    && !(message.isGoal && refreshedSegment && !refreshedUser.presentation?.isGoal && !message.isSteered)
    && sessionHistoryUserBoundaryKey(message) === sessionHistoryUserBoundaryKey(refreshedUser)
  ));

  if (currentTurnStart < 0) {
    // A new native turn can appear between core refreshes. Keep the previous
    // turn's trace and append the new core-only turn until its trace arrives.
    return [...mergeCoreSessionHistory(currentHistory, refreshed.slice(0, refreshedTurnStart)),
      ...refreshed.slice(refreshedTurnStart), ...queued];
  }

  const confirmsSend = (currentHistory[currentTurnStart].sendState || currentHistory[currentTurnStart].awaitingHistory)
    && refreshedHistoryConfirmsOptimisticUser(
      currentHistory,
      refreshed,
      findUserBoundaryMatch(currentHistory, refreshed, Math.max(0, currentHistory.length - refreshed.length)) ?? 0,
      currentTurnStart,
    );

  const mergedPrefix = mergeCoreSessionHistory(
    currentHistory.slice(0, currentTurnStart),
    refreshed.slice(0, refreshedTurnStart),
  );
  currentHistory = [...mergedPrefix, ...currentHistory.slice(currentTurnStart)];
  currentTurnStart = mergedPrefix.length;

  const currentTurnEnd = currentHistory.findIndex((message, index) => (
    index > currentTurnStart && message.role === "user" && !message.isCompactionSummary
  ));
  const insertionIndex = currentTurnEnd < 0 ? currentHistory.length : currentTurnEnd;
  const currentAssistantIndexes: number[] = [];
  for (let index = currentTurnStart + 1; index < insertionIndex; index += 1) {
    if (isCoreAssistantMessage(currentHistory[index])) currentAssistantIndexes.push(index);
  }
  const refreshedAssistants = refreshed
    .slice(refreshedTurnStart + 1)
    .filter(isCoreAssistantMessage);
  const refreshedRevision = refreshed.find((message) => message.executionTrace)?.executionTrace?.revision;
  const merged = currentHistory.map((message) => message.executionTrace && refreshedRevision
    ? {
        ...message,
        executionTrace: { ...message.executionTrace, revision: refreshedRevision },
      }
    : message);
  merged[currentTurnStart] = {
    ...merged[currentTurnStart],
    ...(persistedUserIndex >= 0 && refreshedSegment ? { id: refreshedUser.id } : {}),
    presentation: mergeRunResultPresentation(merged[currentTurnStart].presentation, refreshedUser.presentation),
  };
  if (confirmsSend) {
    merged[currentTurnStart] = {
      ...merged[currentTurnStart],
      id: refreshedUser.id.startsWith("history-message.v1.")
        ? refreshedUser.id
        : merged[currentTurnStart].id,
      sendState: undefined,
      awaitingHistory: undefined,
    };
  }
  const refreshedTrace = refreshed
    .slice(refreshedTurnStart + 1)
    .find((message) => message.executionTrace && (!refreshedSegment || message.executionTrace.turnId === refreshedSegment.turnId));
  const currentTraceIndex = currentHistory.findIndex((message, index) => (
    index > currentTurnStart
    && index < insertionIndex
    && message.executionTrace?.turnId === refreshedTrace?.executionTrace?.turnId
  ));
  if (refreshedTrace && currentTraceIndex >= 0) {
    const currentTrace = currentHistory[currentTraceIndex].executionTrace;
    merged[currentTraceIndex] = {
      ...refreshedTrace,
      id: currentTrace?.segmentIndex === refreshedTrace.executionTrace?.segmentIndex
        ? currentHistory[currentTraceIndex].id : refreshedTrace.id,
      timestamp: currentHistory[currentTraceIndex].timestamp,
      executionTrace: {
        ...refreshedTrace.executionTrace!,
        ...(currentTrace?.historyItemKeys ? { historyItemKeys: currentTrace.historyItemKeys } : {}),
        ...(currentTrace?.liveMessages ? { liveMessages: currentTrace.liveMessages } : {}),
      },
    };
  }
  const shared = Math.min(currentAssistantIndexes.length, refreshedAssistants.length);

  for (let index = 0; index < shared; index += 1) {
    const currentIndex = currentAssistantIndexes[index];
    const previous = merged[currentIndex];
    const next = refreshedAssistants[index];
    merged[currentIndex] = {
      ...previous,
      ...next,
      id: next.presentation?.nativeMessageId ?? (next.id.startsWith("history-message.v1.") ? next.id : previous.id),
      timestamp: previous.timestamp,
      images: next.images ?? previous.images,
      presentation: mergeRunResultPresentation(previous.presentation, next.presentation),
    };
  }

  if (refreshedAssistants.length > shared) {
    merged.splice(insertionIndex, 0, ...refreshedAssistants.slice(shared));
  }
  // The input can be visible before its first event. Keep its native segment
  // so a trace refresh can move replayed items out of the preceding segment.
  if (refreshedSegment && refreshedTrace && currentTraceIndex < 0) {
    merged.splice(currentTurnStart + 1, 0, refreshedTrace);
  }
  return [...merged, ...queued];
}

function isCoreAssistantMessage(message: ChatMessage): boolean {
  const presentation = message.presentation;
  // Legacy native history can store the completed answer and its reasoning on
  // one row. Keep that answer in the merge so it can replace a live fragment.
  const completedAnswer = Boolean(message.content.trim()
    && (presentation?.agentMessagePhase === "final_answer" || presentation?.forkPoint));
  return message.role === "assistant"
    && !message.executionTrace
    && !message.toolCalls?.length
    && !message.askUser
    && !message.isCompactionSummary
    && presentation?.agentMessagePhase !== "commentary"
    && (!presentation?.reasoning?.length || completedAnswer);
}

/** Native snapshots can omit resolved interactions before a transcript card exists. */
export function retainAnsweredSessionQuestions(
  current: readonly ChatMessage[],
  refreshed: ChatMessage[],
): ChatMessage[] {
  let merged = refreshed;
  const matched = new Set<string>();
  const aliases = new Map<string, string>();
  const anchorIndex = (message: ChatMessage): number => {
    const id = aliases.get(message.id) ?? message.id;
    const identity = merged.findIndex(candidate => candidate.id === id
      || Boolean(message.askUser && candidate.askUser?.questionId === message.askUser.questionId));
    if (identity >= 0) return identity;
    if (message.askUser || message.isQueued) return -1;
    const candidates = merged.flatMap((candidate, index) => !candidate.askUser && !candidate.isQueued
      && sessionHistoryMessagesAlign(message, candidate, sessionHistoryMessageMatchKey(candidate)) ? [index] : []);
    return candidates.length === 1 ? candidates[0] : -1;
  };
  current.forEach((message, index) => {
    const question = message.askUser;
    if (!question?.answered || message.isQueued) return;
    let target = merged.findIndex(candidate => candidate.askUser?.questionId === question.questionId);
    let before = -1;
    let after = -1;
    if (target < 0) {
      for (let cursor = index - 1; cursor >= 0 && before < 0; cursor -= 1) before = anchorIndex(current[cursor]);
      for (let cursor = index + 1; cursor < current.length && after < 0; cursor += 1) after = anchorIndex(current[cursor]);
      // A native transcript can assign a new question ID. Reconcile only one
      // settled occurrence inside the same surrounding message anchors.
      if (before >= 0 || after >= 0) target = merged.findIndex((candidate, candidateIndex) => (
        candidateIndex > before && (after < 0 || candidateIndex < after)
        && !matched.has(candidate.id) && candidate.presentation?.question?.status === "answered"
        && candidate.askUser?.answered && candidate.askUser.question === question.question
        && candidate.askUser.answer === question.answer
        && JSON.stringify(candidate.askUser.options) === JSON.stringify(question.options)
        && JSON.stringify(candidate.askUser.fields) === JSON.stringify(question.fields)
        && Boolean(candidate.askUser.multiSelect) === Boolean(question.multiSelect)
      ));
    }
    if (target >= 0) {
      const native = merged[target];
      matched.add(native.id);
      aliases.set(message.id, native.id);
      if (native.askUser?.answered && native.askUser.answer && native.askUser.answer !== "已处理") return;
      merged = merged.slice();
      merged[target] = {
        ...native,
        askUser: { ...native.askUser, ...question, questionId: native.askUser!.questionId, cancelled: false },
        ...(native.presentation?.question ? { presentation: { ...native.presentation,
          question: { ...native.presentation.question, status: "answered", answer: question.answer },
        } } : {}),
      };
      return;
    }
    const insertionIndex = after >= 0 ? after : before >= 0 ? before + 1 : Math.min(index, merged.length);
    merged = [...merged.slice(0, insertionIndex), message, ...merged.slice(insertionIndex)];
    matched.add(message.id);
  });
  return merged;
}

export function mergeRefreshedSessionHistory(
  current: ChatMessage[],
  refreshed: ChatMessage[],
): ChatMessage[] {
  if (refreshed.length === 0) return current;
  if (current.length === 0) return refreshed;

  const currentKeys = current.map(sessionHistoryMessageMatchKey);
  const refreshedKeys = refreshed.map(sessionHistoryMessageMatchKey);
  const expectedStart = Math.max(0, current.length - refreshed.length);
  const userBoundaryStart = findUserBoundaryMatch(
    current,
    refreshed,
    expectedStart,
  );
  let best = { currentStart: expectedStart, length: 0, distance: Infinity };

  for (let currentIndex = 0; currentIndex < currentKeys.length; currentIndex++) {
    for (let refreshedIndex = 0; refreshedIndex < refreshedKeys.length; refreshedIndex++) {
      if (currentKeys[currentIndex] !== refreshedKeys[refreshedIndex]) continue;
      const currentStart = currentIndex - refreshedIndex;
      if (currentStart < 0) continue;
      let length = 0;
      while (
        currentIndex + length < currentKeys.length
        && refreshedIndex + length < refreshedKeys.length
        && currentKeys[currentIndex + length] === refreshedKeys[refreshedIndex + length]
      ) {
        length += 1;
      }
      const distance = Math.abs(currentStart - expectedStart);
      if (length > best.length || (length === best.length && distance < best.distance)) {
        best = { currentStart, length, distance };
      }
    }
  }

  const replacementStart = userBoundaryStart ?? (best.length > 0 ? best.currentStart : expectedStart);
  const nativeRows = new Map(current.flatMap(message => message.presentation?.nativeMessageId
    ? [[message.presentation.nativeMessageId, message] as const] : []));
  const stableRefreshed = refreshed.map((message, index) => {
    const previous = nativeRows.get(message.presentation?.nativeMessageId ?? "") ?? current[replacementStart + index];
    if (!previous || !sessionHistoryMessagesAlign(previous, message, refreshedKeys[index])) return message;
    const hasPersistedImage = message.presentation?.attachments?.some((attachment) => attachment.imageId || attachment.dataUrl);
    const toolCalls = message.toolCalls?.map((toolCall) => {
      const previousToolCall = previous.toolCalls?.find((candidate) => candidate.id === toolCall.id);
      return previousToolCall?.result === undefined
        ? toolCall
        : { ...toolCall, result: previousToolCall.result, isError: previousToolCall.isError };
    });
    const carried = carryOverOmittedAttachmentImages(previous, message);
    return {
      ...carried,
      content: message.role === "assistant" && message.presentation?.nativeMessageId
        && message.presentation.nativeMessageId === previous.presentation?.nativeMessageId
        && !message.presentation.forkPoint && previous.content.startsWith(message.content)
        ? previous.content : carried.content,
      id: message.presentation?.nativeMessageId && message.role === "assistant"
        ? message.presentation.nativeMessageId
        : message.id.startsWith("history-message.v1.") ? message.id : previous.id,
      timestamp: previous.timestamp,
      images: hasPersistedImage ? undefined : message.images ?? previous.images,
      presentation: mergeRunResultPresentation(previous.presentation, carried.presentation),
      ...(previous.isGoal && !previous.isQueued && message.role === "user"
        && (message.id === previous.id || (previous.awaitingHistory && !message.isSteered
          && (!message.presentation?.executionTrace || message.presentation.isGoal))) ? {
        isGoal: true, sourceMessageId: previous.sourceMessageId ?? previous.id,
      } : {}),
      ...(previous.isSteered ? { isSteered: true, sourceMessageId: previous.sourceMessageId ?? previous.id } : {}),
      ...(toolCalls ? { toolCalls } : {}),
    };
  });
  const queued = current.filter((message) => message.isQueued);
  const currentTail = current.slice(replacementStart).filter((message) => !message.isQueued);
  let reconciledRefreshed = preserveTrailingAssistantSuffix(currentTail, stableRefreshed);
  // A snapshot can trail live delivery. Keep an identified, still-pending
  // part inside its known native parent, even if another input is visible.
  const savedIds = new Set(reconciledRefreshed.flatMap(row => row.presentation?.nativeMessageId ?? []));
  for (const row of currentTail) {
    const id = row.presentation?.nativeMessageId;
    const parent = row.presentation?.nativeParentMessageId;
    if (row.role !== "assistant" || !row.awaitingHistory || !id || !parent || savedIds.has(id) || !savedIds.has(parent)) continue;
    reconciledRefreshed = insertNativeMessage(reconciledRefreshed, row);
    savedIds.add(id);
  }
  // Queue admission and steering can acknowledge several inputs before the
  // native transcript catches up. Retain each unconfirmed turn independently.
  const optimisticTurn: ChatMessage[] = [];
  let retainTurn = false;
  current.forEach((message, index) => {
    if (message.isQueued) return;
    if (message.role === "user" && !message.isCompactionSummary) {
      retainTurn = index >= replacementStart
        && Boolean(message.awaitingHistory || message.sendState)
        && !refreshedHistoryConfirmsOptimisticUser(current, stableRefreshed, replacementStart, index);
    }
    if (retainTurn) optimisticTurn.push(message);
  });
  return retainAnsweredSessionQuestions(current, [
    ...current.slice(0, replacementStart).filter((message) => !message.isQueued),
    ...reconciledRefreshed,
    ...optimisticTurn,
    ...queued,
  ]);
}

function refreshedHistoryConfirmsOptimisticUser(
  current: ChatMessage[],
  refreshed: ChatMessage[],
  replacementStart: number,
  currentIndex: number,
): boolean {
  const pending = current[currentIndex];
  if (!pending || pending.role !== "user") return false;
  if (refreshed.some((candidate) => candidate.id === pending.id)) return true;

  const boundaryKey = sessionHistoryUserBoundaryKey(pending);
  const currentOccurrence = current
    .slice(replacementStart, currentIndex + 1)
    .filter((message) => (
      message.role === "user"
      && !message.isQueued
      && sessionHistoryUserBoundaryKey(message) === boundaryKey
    )).length;
  const refreshedOccurrences = refreshed.filter((message) => (
    message.role === "user"
    && sessionHistoryUserBoundaryKey(message) === boundaryKey
  )).length;
  return refreshedOccurrences >= currentOccurrence;
}

/**
 * Core pages withhold image payloads beyond a server-side inline budget.
 * When a refreshed message reports an omitted attachment that the current
 * view already loaded, keep the loaded data URL instead of dropping the
 * visible image.
 */
function carryOverOmittedAttachmentImages(
  previous: ChatMessage | undefined,
  refreshed: ChatMessage,
): ChatMessage {
  const refreshedAttachments = refreshed.presentation?.attachments;
  const previousAttachments = previous?.presentation?.attachments;
  if (!refreshedAttachments?.length || !previousAttachments?.length) return refreshed;
  if (refreshedAttachments.every((attachment) => attachment.imageId || attachment.dataUrl || attachment.unavailable)) {
    return refreshed;
  }
  const carried = refreshedAttachments.map((attachment) => {
    if (attachment.imageId || attachment.dataUrl || attachment.unavailable || !attachment.omitted) return attachment;
    const match = previousAttachments.find((candidate) => (
      candidate.name === attachment.name && (candidate.imageId || candidate.dataUrl)
    ));
    return match ? { ...attachment, dataUrl: match.dataUrl, imageId: match.imageId, omitted: undefined } : attachment;
  });
  return { ...refreshed, presentation: { ...refreshed.presentation, attachments: carried } };
}

function preserveTrailingAssistantSuffix(
  current: ChatMessage[],
  refreshed: ChatMessage[],
): ChatMessage[] {
  const refreshedTurnStart = refreshed.findLastIndex((message) => message.role === "user" && !message.isQueued);
  if (refreshedTurnStart < 0) return refreshed;

  const boundaryKey = sessionHistoryUserBoundaryKey(refreshed[refreshedTurnStart]);
  let currentTurnStart = -1;
  let closestDistance = Infinity;
  for (let index = 0; index < current.length; index += 1) {
    const message = current[index];
    if (message.role !== "user" || message.isQueued) continue;
    if (sessionHistoryUserBoundaryKey(message) !== boundaryKey) continue;
    const distance = Math.abs(index - refreshedTurnStart);
    if (distance < closestDistance) {
      currentTurnStart = index;
      closestDistance = distance;
    }
  }
  if (currentTurnStart < 0) return refreshed;

  const nextCurrentTurnStart = current.findIndex((message, index) => (
    index > currentTurnStart && message.role === "user" && !message.isQueued
  ));
  const currentTurn = current.slice(
    currentTurnStart + 1,
    nextCurrentTurnStart < 0 ? current.length : nextCurrentTurnStart,
  );
  const refreshedTurn = refreshed.slice(refreshedTurnStart + 1);
  // The native identity determines which part may have advanced since the
  // snapshot. Concatenating every assistant row can move an older delta.
  if (currentTurn.some(row => row.presentation?.nativeMessageId) && refreshedTurn.some(row => row.presentation?.nativeMessageId)) {
    const currentParts = new Map(currentTurn.flatMap(row => row.presentation?.nativeMessageId
      ? [[row.presentation.nativeMessageId, row] as const] : []));
    const savedParts = refreshedTurn.flatMap(row => row.presentation?.nativeMessageId ?? []);
    const result = refreshed.map(row => {
      const live = currentParts.get(row.presentation?.nativeMessageId ?? "");
      return live && !row.presentation?.forkPoint && live.content.length > row.content.length && live.content.startsWith(row.content)
        ? { ...row, content: live.content } : row;
    });
    const liveParts = currentTurn.filter(row => row.presentation?.nativeMessageId);
    if (savedParts.every((id, index) => liveParts[index]?.presentation?.nativeMessageId === id)
      && !refreshedTurn.some(row => row.presentation?.forkPoint)) {
      result.push(...liveParts.slice(savedParts.length));
    }
    return result;
  }
  const currentText = assistantText(currentTurn);
  const refreshedText = assistantText(refreshedTurn);
  if (currentText.length <= refreshedText.length || !currentText.startsWith(refreshedText)) return refreshed;

  const suffix = currentText.slice(refreshedText.length);
  const mergeIndex = refreshed.findLastIndex((message, index) => (
    index > refreshedTurnStart
    && message.role === "assistant"
    && !message.toolCalls?.length
    && !message.askUser
    && !message.isCompactionSummary
  ));
  if (mergeIndex >= 0) {
    return refreshed.map((message, index) => index === mergeIndex
      ? { ...message, content: message.content + suffix }
      : message);
  }

  const suffixSource = currentTurn.findLast((message) => (
    message.role === "assistant"
    && Boolean(message.content)
    && !message.isCompactionSummary
  ));
  return [...refreshed, {
    id: suffixSource?.id ?? crypto.randomUUID(),
    role: "assistant",
    content: suffix,
    timestamp: suffixSource?.timestamp ?? Date.now(),
  }];
}

function assistantText(messages: ChatMessage[]): string {
  return messages
    .filter((message) => message.role === "assistant" && !message.isCompactionSummary)
    .map((message) => message.content)
    .join("");
}

function findUserBoundaryMatch(
  current: ChatMessage[],
  refreshed: ChatMessage[],
  expectedStart: number,
): number | null {
  const refreshedBoundary = refreshed[0];
  if (refreshedBoundary?.role !== "user") return null;
  const sameIdentity = current.findIndex(message => message.role === "user"
    && !message.isQueued && (refreshedBoundary.presentation?.nativeMessageId && message.presentation?.nativeMessageId
      ? message.presentation.nativeMessageId === refreshedBoundary.presentation.nativeMessageId
      : message.id === refreshedBoundary.id));
  if (sameIdentity >= 0) return sameIdentity;
  const refreshedKey = sessionHistoryUserBoundaryKey(refreshedBoundary);
  let best: { start: number; distance: number } | null = null;
  for (let currentIndex = 0; currentIndex < current.length; currentIndex += 1) {
    if (current[currentIndex].role !== "user" || current[currentIndex].isQueued) continue;
    if (refreshedBoundary.presentation?.nativeMessageId && current[currentIndex].presentation?.nativeMessageId) continue;
    if (sessionHistoryUserBoundaryKey(current[currentIndex]) !== refreshedKey) continue;
    const distance = Math.abs(currentIndex - expectedStart);
    if (!best || distance < best.distance) best = { start: currentIndex, distance };
  }
  return best?.start ?? null;
}

function sessionHistoryMessagesAlign(
  current: ChatMessage,
  refreshed: ChatMessage,
  refreshedKey: string,
): boolean {
  if (current.askUser || refreshed.askUser) {
    return Boolean(current.askUser && current.askUser.questionId === refreshed.askUser?.questionId);
  }
  if (current.presentation?.nativeMessageId && refreshed.presentation?.nativeMessageId) {
    return current.role === refreshed.role && current.presentation.nativeMessageId === refreshed.presentation.nativeMessageId;
  }
  if (sessionHistoryMessageMatchKey(current) === refreshedKey) return true;
  if (
    current.role === "assistant"
    && refreshed.role === "assistant"
    && current.content === refreshed.content
    && JSON.stringify(current.toolCalls?.map((toolCall) => toolCall.id) ?? [])
      === JSON.stringify(refreshed.toolCalls?.map((toolCall) => toolCall.id) ?? [])
  ) return true;
  return current.role === "user"
    && refreshed.role === "user"
    && sessionHistoryUserBoundaryKey(current) === sessionHistoryUserBoundaryKey(refreshed);
}

function sessionHistoryUserBoundaryKey(message: ChatMessage): string {
  return JSON.stringify({
    role: message.role,
    content: message.content,
    name: message.name === CA_STEERING_MESSAGE_NAME || message.name?.startsWith("__native_") ? undefined : message.name,
    agentName: message.agentName,
    isCompactionSummary: message.isCompactionSummary,
  });
}

function sessionHistoryMessageMatchKey(message: ChatMessage): string {
  return JSON.stringify({
    role: message.role,
    content: message.content,
    toolCalls: message.toolCalls,
    toolCallId: message.toolCallId,
    toolResultRef: message.toolResultRef,
    name: message.name,
    agentName: message.agentName,
    presentation: message.role === "user" ? undefined : message.presentation,
    questionId: message.askUser?.questionId,
    isCompactionSummary: message.isCompactionSummary,
  });
}
