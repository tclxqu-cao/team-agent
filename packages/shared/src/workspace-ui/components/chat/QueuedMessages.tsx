import type { MessageSkills } from "../../lib/composer/message-skills";
import { useSessionQueue } from "../../lib/chat/use-session-queue";
import { Check, Copy, CornerUpRight, LoaderCircle, Pencil, Trash2 } from "lucide-react";
import { UserMessageText } from "./SkillText";
import QueuedMessageImages from "./QueuedMessageImages";
import QueuedMessageList from "./QueuedMessageList";
import { type ChatMessage } from "../../stores/agentStore";
import { canSteerQueuedMessage } from "../../lib/chat/queued-message-steering";
import { type MessageImagePreview } from "../messages/MessageImageLightbox";

interface QueuedMessagesProps {
  queue: ReturnType<typeof useSessionQueue>;
  visibleMessages: readonly ChatMessage[];
  viewSessionId: string | null;
  hasDurableMessageQueue: boolean;
  canSteerQueuedMessages: boolean;
  messageSkills: MessageSkills;
  setPreviewedMessageImage(image: MessageImagePreview): void;
}

export default function QueuedMessages({
  queue, visibleMessages, viewSessionId, hasDurableMessageQueue, canSteerQueuedMessages,
  messageSkills, setPreviewedMessageImage,
}: QueuedMessagesProps) {
  const {
    editingQueuedId, steeringQueuedMessageIds, reorderQueuedMessage, queuedEditDraft,
    setQueuedEditDraft, saveQueuedMessageEdit, cancelQueuedMessageEdit, handleSteer,
    copyQueuedMessage, copiedQueuedId, beginQueuedMessageEdit, deleteQueuedMessage,
  } = queue;
  const queuedMsgs = visibleMessages.filter(m => m.isQueued && !m.isGoal);
  if (queuedMsgs.length === 0) return null;
  return (
    <QueuedMessageList key={viewSessionId} messages={queuedMsgs}
      disabled={queuedMsgs.some(msg => msg.id === editingQueuedId || steeringQueuedMessageIds.has(msg.id)
        || !canSteerQueuedMessage(msg, hasDurableMessageQueue))}
      onReorder={reorderQueuedMessage}>
      {msg => {
        const isEditing = editingQueuedId === msg.id;
        const isSaving = !canSteerQueuedMessage(msg, hasDurableMessageQueue);
        const isSteering = steeringQueuedMessageIds.has(msg.id);
        return (
          <>
            <div className="queued-message-content">
              <QueuedMessageImages images={msg.images} onPreview={setPreviewedMessageImage} />
              {msg.agentName && (
                <span className="queued-message-agent">@{msg.agentName}</span>
              )}
              {isEditing ? (
                <input
                  autoFocus
                  className="queued-message-edit-input"
                  value={queuedEditDraft}
                  onChange={(event) => setQueuedEditDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      saveQueuedMessageEdit(msg.id);
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      cancelQueuedMessageEdit();
                    }
                  }}
                  aria-label="编辑排队消息内容"
                />
              ) : (
                <span className="queued-message-text" title={msg.content}>
                  <UserMessageText text={msg.content} skills={messageSkills} limit={80} />
                </span>
              )}
            </div>
            <div className="queued-message-actions">
              {canSteerQueuedMessages && (
                <button
                  type="button"
                  className="queued-message-action queued-message-action--accent"
                  onClick={() => void handleSteer(msg.id)}
                  disabled={isSaving || isSteering}
                  title={isSaving ? "正在保存排队消息" : isSteering ? "正在引导" : "引导到当前对话"}
                  aria-label={isSaving ? "正在保存排队消息" : isSteering ? "正在引导排队消息" : "引导排队消息到当前对话"}
                >
                  {isSaving || isSteering
                    ? <LoaderCircle className="spin" size={15} strokeWidth={1.8} aria-hidden="true" />
                    : <CornerUpRight size={15} strokeWidth={1.8} aria-hidden="true" />}
                </button>
              )}
              <button
                type="button"
                className="queued-message-action"
                onClick={() => void copyQueuedMessage(msg.id)}
                title={copiedQueuedId === msg.id ? "已复制" : "复制"}
                aria-label="复制排队消息"
              >
                {copiedQueuedId === msg.id
                  ? <Check size={15} strokeWidth={1.8} aria-hidden="true" />
                  : <Copy size={15} strokeWidth={1.8} aria-hidden="true" />}
              </button>
              <button
                type="button"
                className="queued-message-action"
                onClick={() => isEditing ? saveQueuedMessageEdit(msg.id) : beginQueuedMessageEdit(msg.id)}
                disabled={isEditing && !queuedEditDraft.trim()}
                title={isEditing ? "保存" : "编辑"}
                aria-label={isEditing ? "保存排队消息" : "编辑排队消息"}
              >
                {isEditing
                  ? <Check size={15} strokeWidth={1.8} aria-hidden="true" />
                  : <Pencil size={15} strokeWidth={1.8} aria-hidden="true" />}
              </button>
              <button
                type="button"
                className="queued-message-action queued-message-action--danger"
                onClick={() => deleteQueuedMessage(msg.id)}
                title="删除"
                aria-label="删除排队消息"
              >
                <Trash2 size={15} strokeWidth={1.8} aria-hidden="true" />
              </button>
            </div>
          </>
        );
      }}
    </QueuedMessageList>
  );
}
