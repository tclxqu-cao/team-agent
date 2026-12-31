import { useEffect, useRef, useState, type RefObject } from "react";
import type { AgentApi, SessionGoalState } from "../../../contracts/agent-api";
import type { AgentStore, ChatMessage } from "../../stores/agentStore";
import { reviseSentPreview } from "../../stores/sessionPreviewStore";
import { copyTextToClipboard } from "../../../browser/clipboard";
import { markDurableMessageSteered, moveQueuedMessage } from "./queued-message-order";
import { canSteerQueuedMessage, steerQueuedMessage } from "./queued-message-steering";

interface SessionQueueOptions {
  agentStore: AgentStore;
  conversationApi: AgentApi;
  viewSessionId: string | null;
  viewSessionIdRef: RefObject<string | null>;
  targetSessionId: string | null;
  messages: readonly ChatMessage[];
  hasDurableMessageQueue: boolean;
  canSteerQueuedGoals: boolean;
  goalState: SessionGoalState;
  setGoalState(state: SessionGoalState): void;
  applySessionQueueState(state: SessionGoalState, targetSessionId: string): void;
  setError(error: string | null): void;
}

export function useSessionQueue({
  agentStore, conversationApi, viewSessionId, viewSessionIdRef, targetSessionId, messages,
  hasDurableMessageQueue, canSteerQueuedGoals, goalState, setGoalState, applySessionQueueState, setError,
}: SessionQueueOptions) {
  const { getMessagesForSession, updateMessage, setMessages, setRunningSession } = agentStore.getState();
  const [editingQueuedId, setEditingQueuedId] = useState<string | null>(null);
  const [queuedEditDraft, setQueuedEditDraft] = useState("");
  const [copiedQueuedId, setCopiedQueuedId] = useState<string | null>(null);
  const [steeringQueuedMessageIds, setSteeringQueuedMessageIds] = useState<Set<string>>(() => new Set());
  const steeringQueuedMessageIdsRef = useRef<Set<string>>(new Set());

  const handleSteer = async (msgId: string) => {
    if (!targetSessionId || !conversationApi) return;
    if (steeringQueuedMessageIdsRef.current.has(msgId)) return;
    const msg = getMessagesForSession(targetSessionId).find(m => m.id === msgId);
    if (!msg || !canSteerQueuedMessage(msg, hasDurableMessageQueue)) return;
    steeringQueuedMessageIdsRef.current.add(msgId);
    setSteeringQueuedMessageIds(new Set(steeringQueuedMessageIdsRef.current));
    updateMessage(msgId, (message) => ({ ...message, isSteering: true }), targetSessionId);
    try {
      const state = await steerQueuedMessage(msg, targetSessionId, hasDurableMessageQueue, conversationApi);
      setMessages(
        markDurableMessageSteered(getMessagesForSession(targetSessionId), msgId, Date.now()),
        targetSessionId,
      );
      if (state) applySessionQueueState(state, targetSessionId);
      if (editingQueuedId === msgId) {
        setEditingQueuedId(null);
        setQueuedEditDraft("");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "引导失败");
    } finally {
      updateMessage(msgId, (message) => message.isSteering
        ? { ...message, isSteering: undefined }
        : message, targetSessionId);
      steeringQueuedMessageIdsRef.current.delete(msgId);
      setSteeringQueuedMessageIds(new Set(steeringQueuedMessageIdsRef.current));
    }
  };

  const beginQueuedMessageEdit = (msgId: string) => {
    const message = agentStore.getState().messages.find((item) => item.id === msgId && item.isQueued);
    if (!message) return;
    setEditingQueuedId(msgId);
    setQueuedEditDraft(message.content);
  };

  const cancelQueuedMessageEdit = () => {
    setEditingQueuedId(null);
    setQueuedEditDraft("");
  };

  const saveQueuedMessageEdit = async (msgId: string) => {
    const content = queuedEditDraft.trim();
    const message = agentStore.getState().messages.find((item) => item.id === msgId && item.isQueued);
    if (!message || !content) return;
    try {
      if (message.queueItemId && viewSessionId) {
        applySessionQueueState(
          await conversationApi.updateSessionMessage(viewSessionId, message.queueItemId, content),
          viewSessionId,
        );
      } else {
        updateMessage(msgId, (item) => item.isQueued ? { ...item, content } : item, viewSessionId || undefined);
      }
      if (viewSessionId) reviseSentPreview(viewSessionId, msgId, content);
      cancelQueuedMessageEdit();
    } catch (queueError) {
      setError(queueError instanceof Error ? queueError.message : "排队消息保存失败");
    }
  };

  const copyQueuedMessage = async (msgId: string) => {
    const message = agentStore.getState().messages.find((item) => item.id === msgId && item.isQueued);
    if (!message) return;
    if (!await copyTextToClipboard(message.content)) {
      setError("复制排队消息失败");
      return;
    }
    setCopiedQueuedId(msgId);
    window.setTimeout(() => setCopiedQueuedId((current) => current === msgId ? null : current), 1_200);
  };

  const deleteQueuedMessage = async (msgId: string) => {
    const currentMessages = agentStore.getState().messages;
    const message = currentMessages.find((item) => item.id === msgId && item.isQueued);
    if (!message) return;
    try {
      if (message.queueItemId && viewSessionId) {
        applySessionQueueState(
          await conversationApi.cancelSessionMessage(viewSessionId, message.queueItemId),
          viewSessionId,
        );
      } else {
        setMessages(currentMessages.filter((item) => item.id !== msgId), viewSessionId || undefined);
      }
      if (viewSessionId) reviseSentPreview(viewSessionId, msgId);
      if (editingQueuedId === msgId) cancelQueuedMessageEdit();
    } catch (queueError) {
      setError(queueError instanceof Error ? queueError.message : "排队消息删除失败");
    }
  };

  const reorderQueuedMessage = async (sourceId: string, targetId: string) => {
    const current = viewSessionId ? getMessagesForSession(viewSessionId) : agentStore.getState().messages;
    const reordered = moveQueuedMessage(current, sourceId, targetId);
    if (reordered === current) return;
    const queued = reordered.filter(message => message.isQueued && !message.isGoal);
    if (!viewSessionId || !queued.some(message => message.queueItemId)) {
      setMessages(reordered, viewSessionId || undefined);
      return;
    }
    // Only apply the acknowledged order. Restoring a pre-drag snapshot on
    // failure would also discard output streamed while this request was in flight.
    try {
      const orderedIds = queued.flatMap(message => message.queueItemId ? [message.queueItemId] : []);
      applySessionQueueState(await conversationApi.reorderSessionMessages(viewSessionId, orderedIds), viewSessionId);
    } catch (queueError) {
      if (viewSessionIdRef.current === viewSessionId) {
        setError(queueError instanceof Error ? queueError.message : "排队消息排序保存失败");
      }
    }
  };

  const reorderQueuedGoal = async (sourceGoalId: string, targetGoalId: string) => {
    if (!viewSessionId || sourceGoalId === targetGoalId) return;
    const orderedIds = goalState.queued.map((goal) => goal.id);
    const from = orderedIds.indexOf(sourceGoalId);
    const to = orderedIds.indexOf(targetGoalId);
    if (from < 0 || to < 0) return;
    const nextIds = [...orderedIds];
    nextIds.splice(to, 0, nextIds.splice(from, 1)[0]);
    const previous = goalState;
    setGoalState({
      ...goalState,
      queued: nextIds.map((id, position) => ({
        ...goalState.queued.find((goal) => goal.id === id)!,
        position,
      })),
    });
    try {
      applySessionQueueState(await conversationApi.reorderSessionGoals(viewSessionId, nextIds), viewSessionId);
    } catch (goalError) {
      if (viewSessionIdRef.current === viewSessionId) {
        setGoalState(previous);
        setError(goalError instanceof Error ? goalError.message : "目标排序保存失败");
      }
    }
  };

  const editGoal = async (goalId: string, objective: string) => {
    if (!viewSessionId) return;
    setError(null);
    try {
      const state = await conversationApi.updateSessionGoal(viewSessionId, goalId, objective);
      applySessionQueueState(state, viewSessionId);
      const queued = state.queued.find(goal => goal.id === goalId);
      if (queued?.sourceMessageId) {
        const current = agentStore.getState().getMessagesForSession(viewSessionId);
        setMessages(current.map(message => message.id === queued.sourceMessageId
          ? { ...message, content: queued.objective } : message), viewSessionId);
      }
    } catch (goalError) {
      if (viewSessionIdRef.current === viewSessionId) setError(goalError instanceof Error ? goalError.message : "目标编辑失败");
      throw goalError;
    }
  };

  const steerGoal = async (goalId: string) => {
    if (!viewSessionId) return;
    setError(null);
    try {
      const state = await conversationApi.steerSessionGoal(viewSessionId, goalId);
      const receipt = state.history.find(goal => goal.id === goalId && goal.lastReason === "steered");
      if (receipt?.sourceMessageId) {
        const current = getMessagesForSession(viewSessionId);
        const original = current.find(message => message.id === receipt.sourceMessageId);
        if (original && !original.isSteered) {
          setMessages(markDurableMessageSteered(current, original.id), viewSessionId);
        }
      }
      applySessionQueueState(state, viewSessionId);
    } catch (goalError) {
      if (viewSessionIdRef.current === viewSessionId) setError(goalError instanceof Error ? goalError.message : "目标插入失败");
    }
  };

  const insertGoal = async (goalId: string) => {
    if (canSteerQueuedGoals) {
      await steerGoal(goalId);
    } else if (goalState.queued[0]) {
      await reorderQueuedGoal(goalId, goalState.queued[0].id);
    }
  };

  const removeGoal = async (goalId: string) => {
    if (!viewSessionId) return;
    const wasActive = goalState.active?.id === goalId;
    const queuedGoal = goalState.queued.find((goal) => goal.id === goalId);
    try {
      const state = await conversationApi.cancelSessionGoal(viewSessionId, goalId);
      applySessionQueueState(state, viewSessionId);
      if (queuedGoal?.sourceMessageId) {
        const currentMessages = agentStore.getState().getMessagesForSession(viewSessionId);
        setMessages(
          currentMessages.filter((message) => message.id !== queuedGoal.sourceMessageId),
          viewSessionId,
        );
      }
      if (wasActive && !state.active && agentStore.getState().runningSessionId === viewSessionId) setRunningSession(null);
    } catch (goalError) {
      setError(goalError instanceof Error ? goalError.message : "目标删除失败");
    }
  };

  useEffect(() => {
    if (!editingQueuedId) return;
    if (messages.some((message) => message.id === editingQueuedId && message.isQueued)) return;
    setEditingQueuedId(null);
    setQueuedEditDraft("");
  }, [editingQueuedId, messages]);

  return {
    handleSteer, steeringQueuedMessageIds, editGoal, insertGoal, removeGoal, reorderQueuedGoal,
    editingQueuedId, reorderQueuedMessage, queuedEditDraft, setQueuedEditDraft, saveQueuedMessageEdit,
    cancelQueuedMessageEdit, copyQueuedMessage, copiedQueuedId, beginQueuedMessageEdit, deleteQueuedMessage,
  };
}
