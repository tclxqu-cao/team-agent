import { describe, expect, it } from "vitest";
import { mergeProgressiveSessionHistoryPage, restoreSessionHistoryPage } from "../session-history/session-history";
import {
  findLatestPendingUserMessageId,
  findLatestUnqueuedUserMessageId,
  hideQueuedGoalMessages,
  markDurableMessageSteered,
  moveQueuedMessage,
  projectSessionGoals,
  queuedSessionMessages,
  reconcileDurableQueuedMessages,
  transcriptGoalMessageIds,
} from "./queued-message-order";

describe("moveQueuedMessage", () => {
  it("moves a queued message to the selected queue position", () => {
    const messages = [
      { id: "history" },
      { id: "first", isQueued: true },
      { id: "second", isQueued: true },
      { id: "third", isQueued: true },
    ];

    expect(moveQueuedMessage(messages, "first", "third").map((message) => message.id)).toEqual([
      "history",
      "second",
      "third",
      "first",
    ]);
  });

  it("keeps non-queued history in its original slots", () => {
    const messages = [
      { id: "queued-a", isQueued: true },
      { id: "assistant-history" },
      { id: "queued-b", isQueued: true },
    ];

    expect(moveQueuedMessage(messages, "queued-b", "queued-a").map((message) => message.id)).toEqual([
      "queued-b",
      "assistant-history",
      "queued-a",
    ]);
  });

  it("returns the same collection when either queued message is missing", () => {
    const messages = [{ id: "queued", isQueued: true }];
    expect(moveQueuedMessage(messages, "queued", "missing")).toBe(messages);
  });
});

describe("findLatestUnqueuedUserMessageId", () => {
  it("selects the optimistic message that collided with an existing run", () => {
    expect(findLatestUnqueuedUserMessageId([
      { id: "earlier-user", role: "user" },
      { id: "assistant", role: "assistant" },
      { id: "queued", role: "user", isQueued: true },
      { id: "latest-user", role: "user" },
    ])).toBe("latest-user");
  });

  it("returns null when no unqueued user message exists", () => {
    expect(findLatestUnqueuedUserMessageId([
      { id: "assistant", role: "assistant" },
      { id: "queued", role: "user", isQueued: true },
    ])).toBeNull();
  });
});

describe("findLatestPendingUserMessageId", () => {
  it("selects only the latest pending user message outside the queue", () => {
    expect(findLatestPendingUserMessageId([
      { id: "pending-earlier", role: "user", sendState: "pending" },
      { id: "failed", role: "user", sendState: "failed" },
      { id: "queued", role: "user", sendState: "pending", isQueued: true },
      { id: "pending-latest", role: "user", sendState: "pending" },
    ])).toBe("pending-latest");
  });

  it("returns null when no user message is awaiting admission", () => {
    expect(findLatestPendingUserMessageId([
      { id: "assistant", role: "assistant", sendState: "pending" },
      { id: "failed", role: "user", sendState: "failed" },
    ])).toBeNull();
  });
});

describe("hideQueuedGoalMessages", () => {
  it("hides only messages linked to queued goals", () => {
    const active = { id: "active-message", role: "user" };
    const queued = { id: "queued-message", role: "user" };
    const ordinary = { id: "ordinary-message", role: "user" };

    expect(hideQueuedGoalMessages([active, queued, ordinary], [
      { sourceMessageId: queued.id },
    ])).toEqual([active, ordinary]);
  });

  it("keeps the original collection when queued goals have no linked message", () => {
    const messages = [{ id: "active-message" }, { id: "history-message" }];

    expect(hideQueuedGoalMessages(messages, [{}])).toBe(messages);
    expect(hideQueuedGoalMessages(messages, [{ sourceMessageId: "missing" }])).toEqual(messages);
  });
});

describe("durable goal transcript order", () => {
  const pending = { id: "goal-source", role: "user", content: "finish", timestamp: 1, isGoal: true, isQueued: true };
  const item = { id: "goal-id", sourceMessageId: pending.id, objective: pending.content, createdAt: 1, kind: "goal" as const };
  const user = { id: "earlier-user", role: "user", content: "question", timestamp: 2 };
  const reply = { id: "earlier-reply", role: "assistant", content: "answer", timestamp: 3 };

  it("marks the admitted goal without marking a later ordinary input with the same objective", () => {
    const native = { ...user, id: "native-goal", content: pending.content, presentation: { isGoal: true } };
    const repeated = { ...user, id: "ordinary", content: native.content };
    expect([...transcriptGoalMessageIds([native, repeated], [item])]).toEqual([native.id]);
    expect([...transcriptGoalMessageIds([repeated], [item])]).toEqual([repeated.id]);
    expect([...transcriptGoalMessageIds([repeated, { ...repeated, id: "other" }], [item])]).toEqual([]);
  });

  it("promotes an earlier-submitted goal after the reply to the running input", () => {
    const waiting = reconcileDurableQueuedMessages([pending, user, reply], { active: null, queued: [item], history: [] });
    expect(waiting.filter(message => !message.isQueued)).toEqual([user, reply]);
    const active = reconcileDurableQueuedMessages(waiting, { active: item, queued: [], history: [] });
    expect(active).toEqual([user, reply, { ...pending, isQueued: false, awaitingHistory: true, goalHistoryAnchor: user.id }]);
    expect(reconcileDurableQueuedMessages(active, { active: item, queued: [], history: [] })).toEqual(active);
  });

  it("keeps one goal when native history has loaded before promotion is received", () => {
    const native = { ...pending, id: "native-goal", isQueued: false,
      presentation: { executionTrace: { turnId: "native-turn", segmentIndex: 0 }, isGoal: true } };
    expect(reconcileDurableQueuedMessages([user, reply, native, pending], {
      active: item, queued: [], history: [],
    })).toEqual([user, reply, { ...native, sourceMessageId: pending.id }]);
  });

  it("reconciles an unsegmented history input that arrives before goal promotion, preserving equal earlier and steered inputs", () => {
    const earlier = { ...user, content: pending.content };
    const submitted = { ...pending, goalHistoryAnchor: earlier.id };
    const echoed = { ...earlier, id: "history-message.v1.2.native" };
    const guide = { ...echoed, id: "history-message.v1.3.guide", isSteered: true };
    const active = { active: item, queued: [], history: [] };
    const beforeEcho = reconcileDurableQueuedMessages([earlier, reply, submitted], active);
    expect(beforeEcho.map(row => row.id)).toEqual([earlier.id, reply.id, submitted.id]);
    const afterEcho = reconcileDurableQueuedMessages([earlier, reply, echoed, guide, submitted], active);
    expect(afterEcho.map(row => row.id)).toEqual([earlier.id, reply.id, echoed.id, guide.id]);
    expect(afterEcho[2]).toMatchObject({ isGoal: true, sourceMessageId: pending.id });
    expect(reconcileDurableQueuedMessages(afterEcho, active)).toEqual(afterEcho);
    expect(reconcileDurableQueuedMessages([...beforeEcho, echoed, guide], active)).toEqual(afterEcho);
  });

  it("moves a goal steered by another client to the current transcript tail once", () => {
    const state = { active: null, queued: [], history: [{ ...item, lastReason: "steered" }] };
    const result = reconcileDurableQueuedMessages([pending, user, reply], state);
    expect(result.map(message => message.id)).toEqual([user.id, reply.id, pending.id]);
    expect(result[2]).toMatchObject({ isQueued: false, isSteered: true, awaitingHistory: true });
    expect(reconcileDurableQueuedMessages(result, state)).toEqual(result);
  });
});

describe("markDurableMessageSteered", () => {
  it("moves an accepted durable steer to the current history tail", () => {
    const unrelated = { id: "history", role: "assistant", content: "working", timestamp: 1 };
    const later = { id: "later", role: "assistant", content: "still working", timestamp: 3 };
    const queued = {
      id: "source-1",
      role: "user",
      content: "guide the active turn",
      timestamp: 2,
      isQueued: true,
      queueItemId: "queue-1",
      sendState: "pending" as const,
    };

    const result = markDurableMessageSteered([unrelated, queued, later], queued.id, 4);

    expect(result[0]).toBe(unrelated);
    expect(result[1]).toBe(later);
    expect(result[2]).toEqual({
      ...queued,
      timestamp: 4,
      isQueued: false,
      isSteered: true,
      awaitingHistory: true,
      sourceMessageId: queued.id,
      queueItemId: undefined,
      sendState: undefined,
    });
    expect(reconcileDurableQueuedMessages(result, {
      active: null,
      queued: [],
      history: [],
    })).toEqual(result);
  });

  it("keeps the original collection when the queued message is already gone", () => {
    const messages = [{ id: "history", role: "assistant", content: "working", timestamp: 1 }];
    expect(markDurableMessageSteered(messages, "missing", 2)).toBe(messages);
  });

  it("does not restore an accepted steer from a late queue snapshot, preserving equal new input", () => {
    const accepted = {
      id: "source-accepted", role: "user", content: "same input", timestamp: 2,
      isQueued: false, isSteered: true,
    };
    const stale = {
      active: null,
      queued: [
        { id: "queue-old", sourceMessageId: accepted.id, objective: accepted.content, createdAt: 1, kind: "message" as const },
        { id: "queue-new", sourceMessageId: "source-new", objective: accepted.content, createdAt: 3, kind: "message" as const },
      ],
      history: [],
    };
    const result = reconcileDurableQueuedMessages([accepted], stale);
    expect(result.filter((message) => message.isQueued).map((message) => message.id)).toEqual(["source-new"]);
    expect(result[0]).toEqual(accepted);
    expect(reconcileDurableQueuedMessages(result, stale)).toEqual(result);
  });

  it("does not regress accepted steering when an older snapshot still has the item active", () => {
    const accepted = {
      id: "source-accepted", role: "user", content: "same input", timestamp: 2,
      isQueued: false, isSteered: true,
    };
    expect(reconcileDurableQueuedMessages([accepted], {
      active: { id: "queue-old", sourceMessageId: accepted.id, objective: accepted.content, createdAt: 1, kind: "message" },
      queued: [], history: [],
    })).toEqual([accepted]);
  });
});

describe("reconcileDurableQueuedMessages", () => {
  it("matches queued, active and completed skill commands to their visible native input", () => {
    const content = "/sample 检查";
    const objective = ["以下角色与技能仅用于本条消息，后续消息不自动沿用。", "角色 助手\n校对", "技能 sample\n说明", "本次请求", content].join("\n\n");
    const item = { id: "queue", sourceMessageId: "local", kind: "message" as const, objective, createdAt: 1 };
    const native = { id: "native", role: "user", content, agentName: "助手", timestamp: 2, presentation: { executionTrace: { turnId: "turn" } } };
    const queued = reconcileDurableQueuedMessages([], { active: null, queued: [item], history: [] });
    expect(queued).toMatchObject([{ content, agentName: "助手", isQueued: true }]);
    expect(reconcileDurableQueuedMessages([native], { active: item, queued: [], history: [] }))
      .toMatchObject([{ id: "native", content }]);
    expect(reconcileDurableQueuedMessages([...queued, native], { active: null, queued: [], history: [{ ...item, status: "completed" }] }))
      .toEqual([native]);
    expect(item.objective).toBe(objective);
  });

  it("keeps persisted document names when restoring and starting a queued message", () => {
    const item = {
      id: "queue", sourceMessageId: "source", kind: "message" as const, objective: "查看附件", createdAt: 2,
      messagePayload: { runOptions: { attachments: [{ name: "接口文档.md", mimeType: "text/markdown", data: "" }] } },
    };
    const queued = reconcileDurableQueuedMessages([], { active: null, queued: [item], history: [] });
    expect(queued).toEqual([expect.objectContaining({ fileAttachmentNames: ["接口文档.md"], isQueued: true })]);
    const active = reconcileDurableQueuedMessages(queued, { active: item, queued: [], history: [] });
    expect(active).toEqual([expect.objectContaining({ fileAttachmentNames: ["接口文档.md"], isQueued: false })]);
  });

  it("returns an unadmitted active input to the queue without duplicating earlier equal text", () => {
    const earlier = { id: "native-earlier", role: "user", content: "same request", timestamp: 1 };
    const pending = { id: "source", role: "user", content: earlier.content, timestamp: 2, sendState: "pending" as const };
    const state = {
      active: null,
      queued: [{ id: "queue", sourceMessageId: pending.id, objective: pending.content, kind: "message" as const, status: "queued" as const, createdAt: 2 }],
      history: [],
    };
    const restored = reconcileDurableQueuedMessages([earlier, pending], state);
    expect(restored.filter(message => !message.isQueued)).toEqual([earlier]);
    expect(restored.filter(message => message.isQueued)).toEqual([
      expect.objectContaining({ id: "source", queueItemId: "queue", content: "same request" }),
    ]);
    expect(reconcileDurableQueuedMessages(restored, state)).toEqual(restored);
  });

  it("retains an in-flight steer across repeated consumed-queue snapshots without retaining deleted messages", () => {
    const input = { id: "steering", role: "user", content: "guide now", timestamp: 2, isQueued: true, queueItemId: "queue", isSteering: true };
    const deleted = { ...input, id: "deleted", queueItemId: "deleted-queue", isSteering: false };
    const empty = { active: null, queued: [], history: [] };
    const first = reconcileDurableQueuedMessages([input, deleted], empty);
    expect(first).toEqual([input]);
    expect(reconcileDurableQueuedMessages(first, empty)).toEqual([input]);
    expect(reconcileDurableQueuedMessages([{ ...input, isSteering: false }], empty)).toEqual([]);
  });

  it("does not duplicate an in-flight steer still present in the authoritative queue", () => {
    const input = { id: "steering", role: "user", content: "guide now", timestamp: 2, isQueued: true, queueItemId: "queue", isSteering: true };
    const state = { active: null, queued: [{ id: "queue", sourceMessageId: input.id, objective: input.content, createdAt: 2, kind: "message" as const }], history: [] };
    const result = reconcileDurableQueuedMessages([input], state);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ id: input.id, isQueued: true, isSteering: true, queueItemId: "queue" });
  });

  it("retains an optimistic queued input across a snapshot taken before enqueue acknowledgement", () => {
    const input = { id: "saving", role: "user", content: "next", timestamp: 2, isQueued: true };
    expect(reconcileDurableQueuedMessages([input], { active: null, queued: [], history: [] })).toEqual([input]);
  });

  it("does not resurrect a cancelled queue item", () => {
    const input = { id: "source", role: "user", content: "cancelled", timestamp: 2, isQueued: true, queueItemId: "queue" };
    expect(reconcileDurableQueuedMessages([input], { active: null, queued: [], history: [{ id: "queue", sourceMessageId: "source", objective: "cancelled", createdAt: 2, kind: "message", status: "cancelled" }] })).toEqual([]);
  });

  it("keeps the user bubble before its reply when a queued turn finishes between snapshots", () => {
    const input = { id: "source", role: "user", content: "啥问题 超时", timestamp: 2, isQueued: true, queueItemId: "queue" };
    const reply = { id: "reply", role: "assistant", content: "是事务超时", timestamp: 3 };
    const result = reconcileDurableQueuedMessages([input, reply], {
      active: null, queued: [], history: [{ id: "queue", sourceMessageId: "source", kind: "message", status: "completed", objective: input.content, createdAt: 2 }],
    });
    expect(result.map(message => message.id)).toEqual(["source", "reply"]);
    expect(result[0].isQueued).toBe(false);
    expect(reconcileDurableQueuedMessages(result, { active: null, queued: [], history: [] })).toEqual(result);
  });

  const activeMessageState = {
    active: {
      id: "queue-active",
      sourceMessageId: "source-active",
      objective: "deploy",
      createdAt: 3,
      kind: "message" as const,
    },
    queued: [],
    history: [],
  };
  const coreHistory = { delivery: "core" as const, revision: "rev-1" };
  const steeringTurn = (segments = [1, 2]) => restoreSessionHistoryPage({
    history: coreHistory,
    messages: [
      {
        historyId: "history-active",
        role: "user",
        content: "deploy",
        presentation: { executionTrace: { turnId: "turn-active", segmentIndex: 0 } },
      },
      ...segments.map((segmentIndex) => ({
        historyId: `history-steering-${segmentIndex}`,
        role: "user",
        content: "also fix ask",
        presentation: { executionTrace: { turnId: "turn-active", segmentIndex } },
      })),
    ],
  });

  it("reuses the active turn's initial input after repeated steering inputs", () => {
    const current = steeringTurn();
    const result = reconcileDurableQueuedMessages(current, activeMessageState);

    expect(result.map((message) => message.id)).toEqual(current.map((message) => message.id));
    expect(result.filter((message) => message.role === "user").map((message) => message.content))
      .toEqual(["deploy", "also fix ask", "also fix ask"]);
    expect(result[0]).not.toHaveProperty("sendState");
  });

  it("keeps the original image input in place while an accepted steer awaits its native segment", () => {
    const images = ["data:image/png;base64,AAAA"];
    const state = {
      ...activeMessageState,
      active: { ...activeMessageState.active, messagePayload: { images } },
    };
    const guide = { id: "queue-guide", sourceMessageId: "guide", kind: "message" as const, objective: "also fix ask", createdAt: 4 };
    const initial = steeringTurn([]);
    const queued = reconcileDurableQueuedMessages(initial, { ...state, queued: [guide] });
    let current = markDurableMessageSteered(queued, guide.sourceMessageId, 5);

    for (let refresh = 0; refresh < 2; refresh++) {
      current = reconcileDurableQueuedMessages(current, state);
      expect(current.map(message => message.id)).toEqual([...initial.map(message => message.id), guide.sourceMessageId]);
      expect(current[0].images).toEqual(images);
      expect(current.at(-1)).toMatchObject({ isSteered: true, awaitingHistory: true });
    }
    const native = steeringTurn([1]);
    const refreshed = mergeProgressiveSessionHistoryPage(current, native, "core", coreHistory);
    const confirmed = reconcileDurableQueuedMessages(refreshed, state).filter(message => message.role === "user");
    expect(confirmed).toMatchObject([
      { id: initial[0].id, content: state.active.objective, images },
      { content: guide.objective, isSteered: true, presentation: { executionTrace: { segmentIndex: 1 } } },
    ]);
    expect(confirmed[1].awaitingHistory).toBeUndefined();
  });

  it("still treats a later ordinary optimistic input as a new turn", () => {
    const [original] = steeringTurn();
    const newer = { id: "newer", role: "user" as const, content: "new input", timestamp: 4, sendState: "pending" as const };
    const result = reconcileDurableQueuedMessages([original, newer], activeMessageState);
    expect(result.map(message => message.id)).toEqual([original.id, newer.id, activeMessageState.active.sourceMessageId]);
  });

  it("keeps the ZCode running input and each inline steer in their original positions", () => {
    const current = restoreSessionHistoryPage({ messages: [
      { role: "user", content: "deploy", historyId: "zcode-active" },
      { role: "assistant", content: "working", historyId: "zcode-progress" },
      { role: "user", content: "also check QA", historyId: "zcode-guide", name: "__native_steered:zcode-guide" },
      { role: "user", content: "deploy", historyId: "zcode-guide-repeat", name: "__native_steered:zcode-guide-repeat" },
    ] });

    const result = reconcileDurableQueuedMessages(current, activeMessageState);
    expect(result.map(({ id }) => id)).toEqual(current.map(({ id }) => id));
    expect(result.slice(2).map(({ content, isSteered }) => [content, isSteered])).toEqual([
      ["also check QA", true],
      ["deploy", true],
    ]);
  });

  it("repairs an already appended source copy without dropping steering or attachments", () => {
    const current = steeringTurn();
    const source = {
      id: "source-active",
      role: "user" as const,
      content: "deploy",
      timestamp: 3,
      images: ["data:image/png;base64,AAAA"],
      isQueued: false,
    };
    const polluted = [...current, source];
    const result = reconcileDurableQueuedMessages(polluted, activeMessageState);

    expect(result.map((message) => message.id)).toEqual(current.map((message) => message.id));
    expect(result[0].images).toEqual(source.images);
    expect(result[0].presentation).toEqual(current[0].presentation);
    expect(polluted.at(-1)).toBe(source);
  });

  it("keeps queue agent metadata when the native transcript omits it", () => {
    const current = steeringTurn();
    const state = {
      ...activeMessageState,
      active: { ...activeMessageState.active, messagePayload: { agentName: "reviewer" } },
    };
    const result = reconcileDurableQueuedMessages(current, state);

    expect(result.map((message) => message.id)).toEqual(current.map((message) => message.id));
    expect(result[0].agentName).toBe("reviewer");
  });

  it("keeps the repaired order through successive core and queue refreshes", () => {
    const core = steeringTurn();
    let current = [...core, {
      id: "source-active",
      role: "user" as const,
      content: "deploy",
      timestamp: 3,
      isQueued: false,
    }];
    for (let refresh = 0; refresh < 3; refresh += 1) {
      current = reconcileDurableQueuedMessages(
        mergeProgressiveSessionHistoryPage(current, core, "core", coreHistory),
        activeMessageState,
      );
      expect(current.map((message) => message.id)).toEqual(core.map((message) => message.id));
    }
  });

  it("preserves equal inputs from earlier turns and steering within the active turn", () => {
    const current = steeringTurn();
    const repeatedSteering = { ...current[2], content: "deploy" };
    const earlier = {
      ...current[0],
      id: "history-earlier",
      presentation: { executionTrace: { turnId: "turn-earlier", segmentIndex: 0 } },
    };
    const transcript = [earlier, current[0], current[1], repeatedSteering, ...current.slice(3)];
    const result = reconcileDurableQueuedMessages(transcript, activeMessageState);

    expect(result.map((message) => message.id)).toEqual(transcript.map((message) => message.id));
    expect(result.filter((message) => message.role === "user" && message.content === "deploy"))
      .toHaveLength(3);
  });

  const completedTurn = (turnId: string) => restoreSessionHistoryPage({
    history: coreHistory,
    messages: [
      {
        historyId: `history-message.v1.${turnId}`, role: "user", content: "deploy",
        presentation: { executionTrace: { turnId, segmentIndex: 0 } },
      },
      {
        historyId: `answer-${turnId}`, role: "assistant", content: "done",
        presentation: { forkPoint: { turnId }, agentMessagePhase: "final_answer" },
      },
    ],
  });

  it.each(["active-first", "history-first", "completed-first"])(
    "keeps one queued image input before its answer across %s delivery",
    (order) => {
      const images = ["data:image/png;base64,AAAA"];
      const active = { ...activeMessageState.active, messagePayload: { images } };
      const state = { ...activeMessageState, active };
      const empty = { active: null, queued: [], history: [] };
      const earlier = completedTurn("earlier");
      const current = completedTurn("turn-active");
      const merge = (rows: typeof earlier, tail: typeof current) =>
        mergeProgressiveSessionHistoryPage(rows, [...earlier, ...tail], "core", coreHistory);
      let rows = reconcileDurableQueuedMessages(earlier, { ...empty, queued: [active] });
      if (order === "active-first") rows = reconcileDurableQueuedMessages(rows, state);
      if (order !== "completed-first") {
        rows = reconcileDurableQueuedMessages(merge(rows, steeringTurn([])), state);
        expect(rows.filter(row => row.role === "user")).toHaveLength(2);
      }
      rows = reconcileDurableQueuedMessages(merge(rows, current), state);
      rows = reconcileDurableQueuedMessages(merge(rows, current), empty);
      expect(rows.map(row => row.id)).toEqual([...earlier, ...current].map(row => row.id));
      expect(rows[earlier.length]).toMatchObject({ images, sourceMessageId: active.sourceMessageId });
      expect(rows[earlier.length].sendState).toBeUndefined();
      expect(rows[0].images).toBeUndefined();
    },
  );

  it("ignores a stale waiting snapshot for the recorded source but keeps another equal send", () => {
    const item = activeMessageState.active;
    const next = { ...item, id: "next", sourceMessageId: "source-next" };
    const initial = reconcileDurableQueuedMessages(steeringTurn([]), activeMessageState);
    const rows = reconcileDurableQueuedMessages(initial, { active: null, queued: [item, next], history: [] });
    expect(rows.map(row => row.id)).toEqual([...initial.map(row => row.id), next.sourceMessageId]);
  });

  it("keeps a second equal queued input separate until its own turn arrives", () => {
    const running = steeringTurn([]);
    const waiting = { active: null, queued: [activeMessageState.active], history: [] };
    let rows = reconcileDurableQueuedMessages(running, waiting);
    rows = reconcileDurableQueuedMessages(rows, activeMessageState);
    rows = reconcileDurableQueuedMessages(rows, activeMessageState);
    expect(rows.map(row => row.id)).toEqual([...running.map(row => row.id), "source-active"]);
    const both = [...completedTurn("turn-active"), ...completedTurn("next")];
    rows = mergeProgressiveSessionHistoryPage(rows, both, "core", coreHistory);
    rows = reconcileDurableQueuedMessages(rows, activeMessageState);
    expect(rows.map(row => row.id)).toEqual(both.map(row => row.id));
  });

  it("does not confuse a completed turn with a new equal active input", () => {
    const current = steeringTurn();
    const completed = [...current, {
      id: "final-answer",
      role: "assistant" as const,
      content: "done",
      timestamp: 2,
      presentation: { forkPoint: { turnId: "turn-active" } },
    }];
    const result = reconcileDurableQueuedMessages(completed, activeMessageState);

    expect(result.slice(0, -1)).toEqual(completed);
    expect(result.at(-1)).toMatchObject({ id: "source-active", content: "deploy", sendState: "pending" });
  });

  it("does not replace a steering input that matches a different active objective", () => {
    const current = steeringTurn();
    const state = {
      ...activeMessageState,
      active: { ...activeMessageState.active, objective: "also fix ask" },
    };
    const result = reconcileDurableQueuedMessages(current, state);

    expect(result.slice(0, -1)).toEqual(current);
    expect(result.at(-1)).toMatchObject({ id: "source-active", content: "also fix ask" });
  });

  it("keeps a newly promoted queue input separate from an equal transcript input", () => {
    const current = steeringTurn();
    const queued = {
      id: "source-active",
      role: "user" as const,
      content: "deploy",
      timestamp: 3,
      isQueued: true,
      queueItemId: "queue-active",
    };
    const result = reconcileDurableQueuedMessages([...current, queued], activeMessageState);

    expect(result.slice(0, -1)).toEqual(current);
    expect(result.at(-1)).toMatchObject({ id: "source-active", isQueued: false });
  });

  it("projects an immediately active durable message exactly once", () => {
    const result = reconcileDurableQueuedMessages([], {
      active: {
        id: "queue-1",
        sourceMessageId: "source-1",
        objective: "deploy",
        createdAt: 3,
        kind: "message",
      },
      queued: [],
      history: [],
    });

    expect(result).toEqual([expect.objectContaining({
      id: "source-1",
      role: "user",
      content: "deploy",
      isQueued: false,
      sendState: "pending",
    })]);
  });

  it("replaces only queued messages from the durable broker snapshot", () => {
    const current = [
      { id: "history", role: "assistant", content: "working", timestamp: 1 },
      { id: "local", role: "user", content: "old", timestamp: 2, isQueued: true, queueItemId: "queue-1" },
    ];

    const result = reconcileDurableQueuedMessages(current, {
      active: null,
      queued: [{
        id: "queue-1",
        sourceMessageId: "source-1",
        objective: "edited",
        createdAt: 3,
        kind: "message",
        messagePayload: { agentName: "reviewer", images: ["data:image/png;base64,AAAA"] },
      }],
      history: [],
    });

    expect(result).toEqual([
      current[0],
      expect.objectContaining({
        id: "source-1",
        content: "edited",
        timestamp: 2,
        isQueued: true,
        queueItemId: "queue-1",
      }),
    ]);
    expect(result[1]).not.toHaveProperty("sendState");
  });

  it("moves a durable queue item into chat history after the broker claims it", () => {
    const current = [
      { id: "history", role: "assistant", content: "done", timestamp: 1 },
      {
        id: "source-1",
        role: "user",
        content: "next",
        timestamp: 2,
        images: ["data:image/png;base64,AAAA"],
        isQueued: true,
        queueItemId: "queue-1",
      },
    ];

    expect(reconcileDurableQueuedMessages(current, {
      active: {
        id: "queue-1",
        sourceMessageId: "source-1",
        objective: "next",
        createdAt: 3,
        kind: "message",
      },
      queued: [],
      history: [],
    })).toEqual([
      current[0],
      expect.objectContaining({
        id: "source-1",
        content: "next",
        timestamp: 2,
        images: ["data:image/png;base64,AAAA"],
        isQueued: false,
        queueItemId: undefined,
        sendState: "pending",
      }),
    ]);
  });

  it("does not restore pending after runtime activity already acknowledged the active message", () => {
    const acknowledged = {
      id: "source-1",
      role: "user",
      content: "deploy",
      timestamp: 2,
      isQueued: false,
    };
    const reply = {
      id: "assistant-1",
      role: "assistant",
      content: "working",
      timestamp: 3,
    };

    const result = reconcileDurableQueuedMessages([acknowledged, reply], {
      active: {
        id: "queue-1",
        sourceMessageId: "source-1",
        objective: "deploy",
        createdAt: 3,
        kind: "message",
      },
      queued: [],
      history: [],
    });

    expect(result[0]).toEqual(expect.objectContaining({
      id: "source-1",
      isQueued: false,
    }));
    expect(result[1]).toEqual(reply);
    expect(result[0]).not.toHaveProperty("sendState");
  });

  it("reuses the latest matching transcript user message for an active queue item", () => {
    const current = [
      { id: "earlier-same", role: "user", content: "next", timestamp: 1 },
      { id: "history", role: "assistant", content: "done", timestamp: 2 },
      {
        id: "persisted-active",
        role: "user",
        content: "next",
        timestamp: 4,
      },
    ];

    const result = reconcileDurableQueuedMessages(current, {
      active: {
        id: "queue-1",
        sourceMessageId: "source-1",
        objective: "next",
        createdAt: 3,
        kind: "message",
      },
      queued: [],
      history: [],
    });

    expect(result).toHaveLength(3);
    expect(result[0].id).toBe("earlier-same");
    expect(result[2]).toEqual(expect.objectContaining({
      id: "persisted-active",
      content: "next",
      isQueued: false,
      sendState: "pending",
    }));
  });

  it("keeps a completed active message as ordinary history", () => {
    const completed = { id: "source-1", role: "user", content: "next", timestamp: 2, isQueued: false };

    expect(reconcileDurableQueuedMessages([completed], {
      active: null,
      queued: [],
      history: [],
    })).toEqual([completed]);
  });
});

describe("mixed queue projections", () => {
  const goal = { id: "goal", objective: "goal", createdAt: 1, kind: "goal" as const };
  const legacyGoal = { id: "legacy", objective: "legacy", createdAt: 2 };
  const message = { id: "message", objective: "message", createdAt: 3, kind: "message" as const };
  const state = { active: message, queued: [goal, message], history: [legacyGoal, message] };

  it("projects waiting durable messages for chat bubbles", () => {
    expect(queuedSessionMessages(state)).toEqual([message]);
  });

  it("projects goals without exposing active or historical messages", () => {
    expect(projectSessionGoals(state)).toEqual({
      active: null,
      queued: [goal],
      history: [legacyGoal],
    });
  });
});
