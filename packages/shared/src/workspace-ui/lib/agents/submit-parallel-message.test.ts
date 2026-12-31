import { describe, expect, it, vi } from "vitest";
import type { ParallelConversation, UnifiedSessionSummary } from "../../../contracts/agent-api";
import { createComposerSubmission } from "../chat/chat-submission";
import { reconcileParallelDrafts, submitParallelMessage } from "./submit-parallel-message";

const members = ["codex", "zcode"].map(agentType => ({ id: agentType, agentType })) as UnifiedSessionSummary[];
const group: ParallelConversation = { id: "group", title: "task", cwd: "/code", created: "now", members };
const submission = createComposerSubmission({ text: "review", images: ["photo"], agentIds: ["agent"] });

function setup(existing: ParallelConversation | null) {
  const sessions = {
    group: existing, recipients: ["codex"], create: vi.fn().mockResolvedValue(group),
    submit: vi.fn().mockResolvedValue({ accepted: ["codex"], failed: [] }),
  };
  const options = {
    submission, workspace: { cwd: group.cwd, agentTypes: members.map(m => m.agentType), createWorktree: true },
    viewingAgent: members[1].agentType, onCreated: vi.fn(), onReady: vi.fn(),
  };
  return { sessions, options };
}

describe("parallel composer", () => {
  it("opens the requested member and sends the first message to every member with one receipt", async () => {
    const { sessions, options } = setup(null);
    await submitParallelMessage(sessions, options);
    expect(sessions.create).toHaveBeenCalledWith({ ...options.workspace, title: "review" });
    expect(options.onCreated).toHaveBeenCalledWith(group, members[1]);
    expect(options.onReady).toHaveBeenCalledOnce();
    const [first, second] = sessions.submit.mock.calls[0][0];
    expect(first.member).toBe(members[0]);
    expect(second.member).toBe(members[1]);
    expect(first.message).toMatchObject({ content: "review", agentIds: ["agent"], images: ["photo"], sourceMessageId: expect.any(String) });
    expect(second.message).toEqual(first.message);
  });

  it("uses only selected recipients in an existing conversation and rejects an empty selection", async () => {
    const { sessions, options } = setup(group);
    await submitParallelMessage(sessions, options);
    expect(sessions.create).not.toHaveBeenCalled();
    expect(options.onCreated).not.toHaveBeenCalled();
    expect(sessions.submit).toHaveBeenCalledWith([{ member: members[0], message: expect.any(Object) }]);
    sessions.recipients = [];
    await expect(submitParallelMessage(sessions, options)).rejects.toThrow("请选择至少一位");
    expect(sessions.submit).toHaveBeenCalledOnce();
  });

  it("keeps failed drafts, saves a newer edit and never consumes another conversation's input", () => {
    const drafts = { save: vi.fn(), clear: vi.fn(), sent: vi.fn() };
    const result = {
      group, accepted: ["codex"],
      failed: [{ member: members[1], message: { sourceMessageId: "1", content: "review" }, error: "offline" }],
    };
    const current = { viewedId: "codex", draft: { text: "next", images: [] }, originalInput: "review", sameScope: true };
    expect(reconcileParallelDrafts(result, submission, current, drafts)).toBe(false);
    expect(drafts.save).toHaveBeenCalledWith("codex", current.draft);
    expect(drafts.save).toHaveBeenCalledWith("zcode", { text: "review", images: ["photo"] });
    expect(drafts.sent.mock.calls).toEqual([["codex"]]);
    expect(drafts.clear).not.toHaveBeenCalled();
    current.draft.text = "review";
    expect(reconcileParallelDrafts(result, submission, current, drafts)).toBe(true);
    expect(drafts.clear).toHaveBeenCalledWith("codex");
    expect(reconcileParallelDrafts(result, submission, { ...current, sameScope: false, viewedId: "other" }, drafts)).toBe(false);
  });
});
