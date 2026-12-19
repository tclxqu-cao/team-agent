import { describe, expect, it } from "vitest";
import { questionSkip } from "./question-skip";
import { setQuestionClosure, useQuestionClosures } from "./question-closures";

const labels = (...values: string[]) => values.map(label => ({ label, description: "" }));
const zcode = (method: string) => "zcode-interaction:" + btoa(JSON.stringify(["s", method, "id"]));
describe("question skip", () => {
  it.each([
    "codex:thread:async:item:0", "opencode-question:encoded", "6bc02137-fdfb-43f6-a8b9-1e7be08408e5",
    "acp-question:q", "zcode-pending-question:encoded", zcode("interaction/requestUserInput"),
    "workbuddy-permission:id", "harness:encoded", "copilot:hash",
  ])("does not select an answer for %s", questionId => {
    expect(questionSkip({ questionId, question: "选择方案", options: labels("甲", "乙") })).toEqual({ answer: "跳过此问题" });
  });

  it("uses the native optional ACP field without cancelling the group", () => {
    expect(questionSkip({ questionId: "acp-question:req", question: "可选项", allowFreeText: false,
      options: [...labels("蓝"), { label: "跳过", description: "不提交此字段" }],
    })).toEqual({ answer: "跳过", indices: [1] });
  });

  it.each([
    { questionId: "acp-permission:1" }, { questionId: "qoder-permission:1" },
    { questionId: zcode("interaction/requestPermission") }, { questionId: "zcode-interaction:broken" },
    { questionId: "workbuddy-permission:q", options: labels("Allow once", "Deny") },
    { questionId: "copilot:q", options: labels("确认", "取消") },
    { questionId: "copilot:q", options: [{ label: "Approve", description: "approve" }] },
    { questionId: "harness:request", options: labels("允许一次", "拒绝") },
    { questionId: "ca", options: labels("允许一次", "本会话允许", "拒绝", "取消本轮") },
    { questionId: "native:run:req", options: labels("允许一次", "本会话允许", "拒绝", "取消") },
  ])("never sends a skip for an approval (%j)", card => {
    expect(questionSkip({ ...card, question: "执行？" })).toBeUndefined();
  });
});

describe("shared question visibility", () => {
  it("keeps a failed skip closed, can reopen manually and respects a concurrent receipt", () => {
    const id = "test:question:1";
    const state = () => useQuestionClosures.getState().get(id);
    setQuestionClosure(id, "dismissed");
    expect(state()).toBe("dismissed");
    setQuestionClosure(id, "failed");
    expect(state()).toBe("failed");
    setQuestionClosure(id, null);
    expect(state()).toBeUndefined();
    setQuestionClosure(id, "resolved");
    setQuestionClosure(id, "failed");
    expect(state()).toBe("resolved");
    expect(useQuestionClosures.getState().has("test:question:2")).toBe(false);
  });
});
