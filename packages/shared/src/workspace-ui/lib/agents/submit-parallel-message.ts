import type {
  AgentType, CreateParallelSessionsInput, ParallelConversation, UnifiedSessionSummary,
} from "../../../contracts/agent-api";
import type { ChatSubmission } from "../chat/chat-submission";
import type { dispatchParallelMessages } from "./parallel-message-dispatch";

interface ParallelSessionPort {
  group: ParallelConversation | null;
  recipients: readonly string[];
  create(input: CreateParallelSessionsInput): Promise<ParallelConversation>;
  submit(attempts: Parameters<typeof dispatchParallelMessages>[0]): ReturnType<typeof dispatchParallelMessages>;
}

interface ParallelSubmission {
  submission: ChatSubmission;
  workspace: Omit<CreateParallelSessionsInput, "title">;
  viewingAgent: AgentType;
  onCreated(group: ParallelConversation, first: UnifiedSessionSummary): Promise<void>;
  onReady(): void;
}

/** A new conversation targets every member. Later sends honor the explicit recipient list. */
export async function submitParallelMessage(
  sessions: ParallelSessionPort,
  { submission, workspace, viewingAgent, onCreated, onReady }: ParallelSubmission,
) {
  const existing = sessions.group;
  const group = existing ?? await sessions.create({
    ...workspace, title: submission.text.slice(0, 60) || "新会话",
  });
  const targets = existing
    ? group.members.filter(member => sessions.recipients.includes(member.id))
    : group.members;
  if (!targets.length) throw new Error("请选择至少一位接收消息的 Agent");
  if (!existing) {
    await onCreated(group, group.members.find(member => member.agentType === viewingAgent) ?? group.members[0]);
  }
  onReady();
  // A retry for one member must keep the original message identity.
  const sourceMessageId = crypto.randomUUID();
  const result = await sessions.submit(targets.map(member => ({ member, message: {
    sourceMessageId, content: submission.text, images: submission.images,
    agentIds: submission.agentIds, agentName: submission.agentName,
    ...(submission.attachments?.length ? { attachments: submission.attachments } : {}),
  } })));
  return { group, ...result };
}

interface Draft { text: string; images: string[] }

export function reconcileParallelDrafts(
  result: Awaited<ReturnType<typeof submitParallelMessage>>,
  submission: ChatSubmission,
  current: { viewedId: string | null; draft: Draft; originalInput: string; sameScope: boolean },
  drafts: { save(id: string, draft: Draft): void; clear(id: string): void; sent(id: string): void },
) {
  const { viewedId, draft, originalInput, sameScope } = current;
  const consume = submission.clearComposer && draft.text.trim() === originalInput.trim();
  for (const id of result.accepted) {
    if (id === viewedId && !consume) drafts.save(id, draft);
    else if (submission.clearComposer) drafts.clear(id);
    drafts.sent(id);
  }
  for (const { member } of result.failed) {
    drafts.save(member.id, { text: submission.text, images: submission.images ?? [] });
  }
  const stillViewing = sameScope || result.group.members.some(member => member.id === viewedId);
  return stillViewing && result.accepted.length > 0 && consume;
}
