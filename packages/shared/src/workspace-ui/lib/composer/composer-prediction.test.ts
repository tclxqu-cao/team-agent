import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../stores/agentStore";
import { completedPrediction, followUpFromReply, latestPredictionTurn } from "./composer-prediction";

describe("composer predictions across runtimes", () => {
  const answer = { id: "answer", role: "assistant", timestamp: 1, content: "完成了" } as const;

  it.each([{ turnId: "turn" }, { messageId: "msg" }])("uses the same identity live and from history for %j", forkPoint => {
    const turn = completedPrediction({ type: "done", forkPoint, finalText: "完成了" });
    expect(turn).toEqual({ turnId: forkPoint.turnId ?? forkPoint.messageId, reply: "完成了", localOnly: false });
    expect(latestPredictionTurn([{ ...answer, presentation: { forkPoint } }])).toBe(turn?.turnId);
  });

  it("keeps a CA suggestion tied to the model turn across broker delivery and history", () => {
    const turn = completedPrediction({
      type: "done", composerTurnId: "ca-turn", _nativeRunId: "broker-run", finalText: "有三处差异。",
    });
    expect(turn).toEqual({ turnId: "ca-turn", reply: "有三处差异。", localOnly: false });
    const reply = { ...answer, presentation: { composerTurnId: "ca-turn" } };
    expect(latestPredictionTurn([reply])).toBe(turn?.turnId);
    expect(latestPredictionTurn([reply, { id: "u", role: "user", timestamp: 2, content: "继续" }])).toBeUndefined();
    expect(completedPrediction({ type: "done", turnId: "unregistered" }, answer)?.localOnly).toBe(true);
  });

  it("uses only the completed reply locally for agents without a native sample API", () => {
    const reply = "如果你需要，我可以检查一下接口耗时。";
    const turn = completedPrediction({ type: "done", _nativeRunId: "run", finalText: reply });
    expect(turn).toEqual({ turnId: "run", reply, localOnly: true });
    expect(followUpFromReply(turn!.reply)).toBe("请检查一下接口耗时。");
    expect(completedPrediction({ type: "done", finalText: "" }, answer)?.turnId).toBe("answer");
    expect(completedPrediction({ type: "done", finalText: " " })).toBeUndefined();
  });

  it("does not propose actions from failures, replayed snapshots, or in-progress messages", () => {
    for (const flags of [{ _preserveActiveRun: true }, { _nativeRecoveredFromSnapshot: true }, { _ordinaryRecoveredFromSnapshot: true }]) {
      expect(completedPrediction({ type: "done", ...flags }, answer)).toBeUndefined();
    }
    expect(completedPrediction({ type: "error" }, answer)).toBeUndefined();
    const failed = { status: "failed", reason: "provider_error", durationMs: 10 } as const;
    expect(completedPrediction({ type: "done", result: failed }, answer)).toBeUndefined();
    expect(latestPredictionTurn([{ ...answer, presentation: { forkPoint: { messageId: "a" }, runResult: failed } }])).toBeUndefined();
  });
});

describe("follow-up from the completed reply", () => {
  it("uses the stated next step and leaves extra context out of the draft", () => {
    expect(followUpFromReply("本地构建已通过。\n\n**首次需要发布一版带在线更新功能的客户端。** 从这版开始就能检查更新。"))
      .toBe("请发布一版带在线更新功能的客户端。");
    expect(followUpFromReply("Next step: verify version 1.2.3 on Android. Build checks passed."))
      .toBe("Verify version 1.2.3 on Android.");
  });

  it("leaves the draft empty when the reply has no next step", () => {
    expect(followUpFromReply("修改完成，测试通过。")).toBeNull();
    expect(followUpFromReply("示例\n```text\n下一步删除目录。\n```")).toBeNull();
  });
});

describe("restoring a Codex suggestion", () => {
  const reply: ChatMessage = {
    id: "answer", role: "assistant", timestamp: 1, content: "完成了",
    presentation: { forkPoint: { turnId: "done" } },
  };

  it("uses the latest completed turn, never a previous one", () => {
    expect(latestPredictionTurn([reply])).toBe("done");
    const user: ChatMessage = { id: "u", role: "user", timestamp: 2, content: "继续" };
    expect(latestPredictionTurn([reply, user])).toBeUndefined();
    expect(latestPredictionTurn([reply, { ...reply, presentation: undefined }])).toBeUndefined();
    expect(latestPredictionTurn([{ ...user, isQueued: true }, reply])).toBeUndefined();
    expect(latestPredictionTurn([{ ...reply, presentation: {
      ...reply.presentation, agentMessagePhase: "commentary",
    } }])).toBeUndefined();
  });
});
