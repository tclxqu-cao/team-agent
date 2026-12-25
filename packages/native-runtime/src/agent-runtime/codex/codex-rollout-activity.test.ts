import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import {
  CodexRolloutActivityReader,
  CodexRolloutCommentaryReader,
  CodexRolloutUserMessageReader,
  codexRolloutActivityFromLine,
  readCodexRolloutFinalizingAnswer,
} from "./codex-rollout-activity.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, {
    recursive: true,
    force: true,
  })));
});

function event(type: string): string {
  return JSON.stringify({ type: "event_msg", payload: { type } });
}

async function temporaryRollout(content: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "codex-rollout-activity-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "rollout.jsonl");
  await writeFile(path, content);
  return path;
}

describe("codexRolloutActivityFromLine", () => {
  it.each(["task_started", "turn_started"])("maps %s to running", (type) => {
    expect(codexRolloutActivityFromLine(event(type))).toBe("running");
  });

  it.each(["task_complete", "turn_complete", "turn_aborted"])("maps %s to idle", (type) => {
    expect(codexRolloutActivityFromLine(event(type))).toBe("idle");
  });

  it("ignores unrelated, malformed, and incomplete records", () => {
    expect(codexRolloutActivityFromLine('{"type":"event_msg","payload":{"type":"item_completed"}}')).toBe("unknown");
    expect(codexRolloutActivityFromLine('{"type":"event_msg"')).toBe("unknown");
    expect(codexRolloutActivityFromLine(" ")).toBe("unknown");
  });
});

describe("CodexRolloutActivityReader", () => {
  it("finds the newest lifecycle record across small reverse-read chunks", async () => {
    const path = await temporaryRollout([
      event("task_started"),
      JSON.stringify({ type: "event_msg", payload: { type: "item_completed", text: "x".repeat(80) } }),
      event("task_complete"),
      JSON.stringify({ type: "event_msg", payload: { type: "token_count" } }),
      "",
    ].join("\n"));

    await expect(new CodexRolloutActivityReader(17).read(path)).resolves.toBe("idle");
  });

  it("reports an unfinished external turn as running despite malformed trailing JSON", async () => {
    const path = await temporaryRollout(`${event("task_started")}\n{"type":"event_msg"`);

    await expect(new CodexRolloutActivityReader(19).read(path)).resolves.toBe("running");
  });

  it("ignores a pre-reboot start until the rollout records new activity", async () => {
    const path = await temporaryRollout(`${event("task_started")}\n`);
    const beforeBoot = new Date(Date.now() - (uptime() + 60) * 1000);
    await utimes(path, beforeBoot, beforeBoot);
    const reader = new CodexRolloutActivityReader(19);

    await expect(reader.read(path)).resolves.toBe("idle");
    await appendFile(path, `${event("task_started")}\n`);
    await expect(reader.read(path)).resolves.toBe("running");
  });

  it("incrementally transitions from running to completed and aborted", async () => {
    const path = await temporaryRollout(`${event("task_started")}\n`);
    const reader = new CodexRolloutActivityReader(23);

    await expect(reader.read(path)).resolves.toBe("running");
    await appendFile(path, `${event("task_complete")}\n`);
    await expect(reader.read(path)).resolves.toBe("idle");
    await appendFile(path, `${event("task_started")}\n${event("turn_aborted")}\n`);
    await expect(reader.read(path)).resolves.toBe("idle");
  });

  it("retains an incomplete trailing record until the next append completes it", async () => {
    const path = await temporaryRollout(`${event("task_complete")}\n{"type":"event_msg","payload":{"type":"task_`);
    const reader = new CodexRolloutActivityReader(29);

    await expect(reader.read(path)).resolves.toBe("idle");
    await appendFile(path, 'started"}}\n');
    await expect(reader.read(path)).resolves.toBe("running");
  });

  it("skips oversized JSONL records without retaining them across reads", async () => {
    const oversizedRecord = JSON.stringify({
      type: "event_msg",
      payload: { type: "item_completed", output: "x".repeat(512 * 1024) },
    });
    const path = await temporaryRollout(`${event("task_started")}\n${oversizedRecord}`);
    const reader = new CodexRolloutActivityReader(4093);

    await expect(reader.read(path)).resolves.toBe("running");
    await appendFile(path, `\n${event("task_complete")}\n`);
    await expect(reader.read(path)).resolves.toBe("idle");
  });

  it("resets cached activity after truncation", async () => {
    const path = await temporaryRollout(`${event("task_started")}\n${JSON.stringify({ padding: "x".repeat(100) })}\n`);
    const reader = new CodexRolloutActivityReader(31);

    await expect(reader.read(path)).resolves.toBe("running");
    await writeFile(path, `${event("task_complete")}\n`);
    await expect(reader.read(path)).resolves.toBe("idle");
  });

  it("resets cached activity after replacement and returns unknown for missing files", async () => {
    const path = await temporaryRollout(`${event("task_started")}\n`);
    const reader = new CodexRolloutActivityReader(37);

    await expect(reader.read(path)).resolves.toBe("running");
    await rm(path);
    await writeFile(path, `${event("task_complete")}\n`);
    await expect(reader.read(path)).resolves.toBe("idle");
    await rm(path);
    await expect(reader.read(path)).resolves.toBe("unknown");
  });
});

describe("readCodexRolloutFinalizingAnswer", () => {
  const finalAnswer = (turnId = "turn-1", text = "durable final") => JSON.stringify({
    type: "response_item",
    payload: {
      type: "message",
      id: "message-1",
      role: "assistant",
      content: [{ type: "output_text", text }],
      phase: "final_answer",
      internal_chat_message_metadata_passthrough: { turn_id: turnId },
    },
  });

  it("recovers a raw final answer only with a matching visible message", async () => {
    const path = await temporaryRollout([
      event("task_started"),
      finalAnswer(),
      JSON.stringify({ type: "event_msg", payload: { type: "token_count" } }),
      "",
    ].join("\n"));

    await expect(readCodexRolloutFinalizingAnswer(path)).resolves.toBeNull();
    await expect(readCodexRolloutFinalizingAnswer(path, (answer) => (
      answer.turnId === "turn-1" && answer.itemId === "message-1"
    ))).resolves.toEqual({
      turnId: "turn-1",
      itemId: "message-1",
      text: "durable final",
    });
  });

  it("stops at terminal and newer-start boundaries", async () => {
    const completed = await temporaryRollout(`${event("task_started")}\n${finalAnswer()}\n${event("task_complete")}\n`);
    const restarted = await temporaryRollout(`${event("task_started")}\n${finalAnswer()}\n${event("task_started")}\n`);

    await expect(readCodexRolloutFinalizingAnswer(completed, () => true)).resolves.toBeNull();
    await expect(readCodexRolloutFinalizingAnswer(restarted, () => true)).resolves.toBeNull();
  });

  it("recognizes the item_completed AgentMessage shape", async () => {
    const path = await temporaryRollout(`${event("task_started")}\n${JSON.stringify({
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-2",
        item: {
          type: "AgentMessage",
          id: "message-2",
          content: [{ type: "Text", text: "second final" }],
          phase: "final_answer",
        },
      },
    })}\n`);

    await expect(readCodexRolloutFinalizingAnswer(path)).resolves.toEqual({
      turnId: "turn-2",
      itemId: "message-2",
      text: "second final",
    });
  });
});

describe("CodexRolloutCommentaryReader", () => {
  const commentary = (id: string, text: string) => JSON.stringify({
    type: "response_item",
    payload: {
      type: "message",
      id,
      role: "assistant",
      content: [{ type: "output_text", text }],
      phase: "commentary",
      internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
    },
  });

  it("deduplicates repeated rollout records and incrementally reads appended commentary", async () => {
    const path = await temporaryRollout([
      event("task_started"),
      commentary("message-1", "正在检查文件"),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: "turn-1",
          item: {
            type: "AgentMessage",
            id: "message-1",
            content: [{ type: "Text", text: "正在检查文件" }],
            phase: "commentary",
          },
        },
      }),
      "",
    ].join("\n"));
    const reader = new CodexRolloutCommentaryReader(37);

    await expect(reader.read(path, "turn-1")).resolves.toMatchObject({
      commentary: [{ turnId: "turn-1", itemId: "message-1", text: "正在检查文件" }],
    });

    await appendFile(path, `${commentary("message-2", "正在运行测试")}\n`);
    await expect(reader.read(path, "turn-1")).resolves.toMatchObject({
      commentary: [
        { itemId: "message-1", text: "正在检查文件" },
        { itemId: "message-2", text: "正在运行测试" },
      ],
    });
  });
});

describe("CodexRolloutUserMessageReader", () => {
  const goalEvent = (type: string, fields: Record<string, unknown> = {}) => JSON.stringify({
    type: "event_msg", payload: { type, ...fields },
  });

  it("collects history metadata using one existing incremental read", async () => {
    const path = await temporaryRollout([
      goalEvent("task_started", { turn_id: "t" }),
      goalEvent("task_complete", { turn_id: "t", duration_ms: 1000 }),
      "",
    ].join("\n"));
    const reader = new CodexRolloutUserMessageReader();
    const read = vi.spyOn(reader, "read");
    const snapshot = await reader.readSnapshot(path);
    expect(read).toHaveBeenCalledTimes(1);
    expect(snapshot.completionDurations.get("t")).toBe(1000);
    expect(snapshot.timelineItems).toEqual([]);
    expect(snapshot.generatedImages.size).toBe(0);
    await appendFile(path, goalEvent("task_complete", { turn_id: "next", duration_ms: 2000 }) + "\n");
    const next = await reader.readSnapshot(path);
    expect(read).toHaveBeenCalledTimes(2);
    expect([...next.completionDurations]).toEqual([["t", 1000], ["next", 2000]]);
  });

  it("rebuilds compact file indexes on restart and tracks appended turns without caching patch bodies", async () => {
    const patch = goalEvent("item_completed", { turn_id: "t", item: {
      type: "FileChange", status: "completed", id: "patch", changes: {
        "/repo/report": { type: "update", unified_diff: "@@ -1 +1 @@\n-old\n+private" },
        "/repo/new": { type: "add", content: "one\ntwo\n" },
      },
    } });
    const path = await temporaryRollout([goalEvent("task_started", { turn_id: "t" }), patch, patch, ""].join("\n"));
    const reader = new CodexRolloutUserMessageReader(31);
    await reader.read(path);
    expect(reader.cachedFileChanges(path, "t")).toBeUndefined();
    await appendFile(path, [
      goalEvent("item_completed", { turn_id: "t", item: { type: "FileChange", status: "failed", id: "error" } }),
      goalEvent("task_complete", { turn_id: "t" }),
      goalEvent("task_started", { turn_id: "read" }), goalEvent("task_complete", { turn_id: "read" }), "",
    ].join("\n"));
    for (const instance of [reader, new CodexRolloutUserMessageReader()]) {
      await instance.read(path);
      expect(instance.cachedFileChanges(path, "t")).toEqual([{
        itemId: "patch", byteSize: expect.any(Number), changes: [
          { path: "/repo/report", kind: "update", lineStats: { added: 1, removed: 1 } },
          { path: "/repo/new", kind: "add", lineStats: { added: 2, removed: 0 } },
        ],
      }]);
      expect(instance.cachedFileChanges(path, "read")).toEqual([]);
      expect(instance.cachedFileChanges(path, "unknown")).toBeUndefined();
    }
    await writeFile(path, goalEvent("task_started", { turn_id: "other" }) + "\n");
    await reader.read(path);
    expect(reader.cachedFileChanges(path, "t")).toBeUndefined();
  });

  it("does not report an oversized or unsupported edit as an empty index", async () => {
    const path = await temporaryRollout(["large", "unknown"].flatMap(turn_id => [
      goalEvent("task_started", { turn_id }),
      goalEvent("item_completed", { turn_id, item: { type: "FileChange", status: "completed", id: "edit",
        changes: { file: turn_id === "large" ? { type: "add", content: "a".repeat(300000) } : { type: "unknown" } } } }),
      goalEvent("task_complete", { turn_id }), "",
    ]).join("\n"));
    const reader = new CodexRolloutUserMessageReader();
    await reader.read(path);
    for (const id of ["large", "unknown"]) expect(reader.cachedFileChanges(path, id)).toBeUndefined();
  });

  it("retains explicit terminal durations through appended partial records and file replacement", async () => {
    const path = await temporaryRollout([
      goalEvent("task_started", { turn_id: "first", started_at: 1 }),
      goalEvent("task_complete", { turn_id: "first", duration_ms: 2967665 }),
      goalEvent("turn_aborted", { turn_id: "stopped", duration_ms: 0 }),
      goalEvent("task_complete", { turn_id: "untimed", started_at: 1, completed_at: 99 }),
      goalEvent("task_complete", { turn_id: "negative", duration_ms: -1 }),
      goalEvent("task_complete", { turn_id: "string", duration_ms: "1000" }),
      "",
    ].join("\n"));
    const reader = new CodexRolloutUserMessageReader(31);
    expect([...await reader.readCompletionDurations(path)]).toEqual([["first", 2967665], ["stopped", 0]]);

    const completion = goalEvent("turn_complete", { turn_id: "second", duration_ms: 1200 });
    await appendFile(path, completion.slice(0, -4));
    expect((await reader.readCompletionDurations(path)).has("second")).toBe(false);
    await appendFile(path, `${completion.slice(-4)}\n`);
    const durations = await reader.readCompletionDurations(path);
    expect(durations.get("second")).toBe(1200);
    durations.clear();
    expect((await reader.readCompletionDurations(path)).get("first")).toBe(2967665);

    await writeFile(path, `${goalEvent("task_complete", { turn_id: "replacement", duration_ms: 250 })}\n`);
    expect([...await reader.readCompletionDurations(path)]).toEqual([["replacement", 250]]);
  });

  it("restores a native goal once, including across incremental reads and progress updates", async () => {
    const goal = { objective: "verify Windows plan", status: "active", createdAt: 10 };
    const path = await temporaryRollout(`${goalEvent("thread_goal_updated", { goal })}\n`);
    const reader = new CodexRolloutUserMessageReader(31);
    expect((await reader.read(path)).size).toBe(0);
    await appendFile(path, `${goalEvent("task_started", {
      turn_id: "goal-turn", turn_attribution: { turn_trigger: "goal" },
    })}\n`);
    expect((await reader.read(path)).get("goal-turn")).toEqual([{
      turnId: "goal-turn", itemId: "codex-goal:goal-turn",
      content: [{ type: "text", text: goal.objective }],
    }]);
    await appendFile(path, [
      goalEvent("thread_goal_updated", { goal: { ...goal, tokensUsed: 100 } }),
      goalEvent("task_started", { turn_id: "continuation", turn_attribution: { turn_trigger: "goal" } }),
      goalEvent("thread_goal_updated", { goal: { ...goal, objective: "revised plan" } }),
      goalEvent("task_started", { turn_id: "revised", turn_attribution: { turn_trigger: "goal" } }),
      "",
    ].join("\n"));
    const messages = await reader.read(path);
    expect(messages.has("continuation")).toBe(false);
    expect(messages.get("revised")?.[0].content[0].text).toBe("revised plan");
  });

  it("does not expose cleared or completed goals or internal continuation prompts", async () => {
    const path = await temporaryRollout([
      goalEvent("thread_goal_updated", { goal: { objective: "cancelled", status: "active" } }),
      goalEvent("thread_goal_cleared"),
      goalEvent("task_started", { turn_id: "cleared", turn_attribution: { turn_trigger: "goal" } }),
      goalEvent("thread_goal_updated", { goal: { objective: "done", status: "complete" } }),
      JSON.stringify({ type: "response_item", payload: { role: "user", content: [
        { type: "input_text", text: '<codex_internal_context source="goal">secret instructions</codex_internal_context>' },
      ] } }),
      "",
    ].join("\n"));
    expect((await new CodexRolloutUserMessageReader().read(path)).size).toBe(0);
  });

  const userMessage = (turnId: string, itemId: string, text: string) => JSON.stringify({
    type: "event_msg",
    payload: {
      type: "item_completed",
      turn_id: turnId,
      item: {
        type: "UserMessage",
        id: itemId,
        content: [{ type: "text", text, text_elements: [] }],
      },
    },
  });

  it("keeps every user message in one turn and incrementally reads appended input", async () => {
    const path = await temporaryRollout(`${userMessage("turn-1", "user-1", "first")}\n`);
    const reader = new CodexRolloutUserMessageReader(31);

    await expect(reader.read(path)).resolves.toEqual(new Map([
      ["turn-1", [{
        turnId: "turn-1",
        itemId: "user-1",
        content: [{ type: "text", text: "first", text_elements: [] }],
      }]],
    ]));

    await appendFile(path, `${userMessage("turn-1", "user-2", "follow-up")}\n`);
    const messages = await reader.read(path);
    expect(messages.get("turn-1")?.map((message) => message.content[0].text))
      .toEqual(["first", "follow-up"]);
  });
});
