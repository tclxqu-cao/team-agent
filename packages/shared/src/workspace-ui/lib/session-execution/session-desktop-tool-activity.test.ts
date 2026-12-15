import { describe, expect, it } from "vitest";
import type { StreamEvent } from "../../stores/agentStore";
import { sessionDesktopStatus } from "../../components/live-view/SessionDesktopProjection";
import { updateSessionDesktopToolActivity } from "./session-desktop-tool-activity";

const cuaCall = {
  type: "tool_call",
  _nativeRunId: "cua-run",
  toolCall: { id: "tool-call", name: "cua_repl:js", arguments: { code: 'await cua.getApp("Example")' } },
} satisfies StreamEvent;

describe("session desktop projection activity", () => {
  it("selects the native run that called CUA even when the desktop lease is empty", () => {
    const activity = updateSessionDesktopToolActivity(new Map(), "codex-session", cuaCall);
    expect(sessionDesktopStatus({ owner: null, queue: [] }, "codex-session", activity.get("codex-session")))
      .toEqual({ runId: "cua-run", isOperating: true, status: "本会话调用了电脑工具" });
    expect(sessionDesktopStatus({ owner: null, queue: [] }, "other-session", activity.get("other-session")))
      .toEqual({ runId: null, isOperating: false, status: "共享桌面" });
  });

  it("distinguishes a queued session from the session operating the computer", () => {
    const first = { sessionId: "first-session", runId: "first-run", title: "First" };
    const second = { sessionId: "second-session", runId: "second-run" };
    const activity = { owner: { kind: "agent" as const, run: first }, queue: [second] };

    expect(sessionDesktopStatus(activity, first.sessionId)).toEqual({
      runId: first.runId, isOperating: true, status: "正在操作电脑",
    });
    expect(sessionDesktopStatus(activity, second.sessionId, second.runId)).toEqual({
      runId: second.runId, isOperating: false, status: "First 正在操作 · 本会话排队第 1 位",
    });
    expect(sessionDesktopStatus(activity, "unrelated-session").isOperating).toBe(false);
  });

  it("ignores shell activity and CUA completion summaries", () => {
    const activity = new Map();
    expect(updateSessionDesktopToolActivity(activity, "codex-session", {
      ...cuaCall, toolCall: { ...cuaCall.toolCall, name: "shell" },
    })).toBe(activity);
    expect(updateSessionDesktopToolActivity(activity, "codex-session", {
      ...cuaCall, toolCall: { ...cuaCall.toolCall, arguments: { completion_summary: "Checked the window" } },
    })).toBe(activity);
  });

  it("keeps projection through the tool result and clears it on the matching terminal event", () => {
    const activity = updateSessionDesktopToolActivity(new Map(), "codex-session", cuaCall);
    expect(updateSessionDesktopToolActivity(activity, "codex-session", { type: "tool_result", _nativeRunId: "cua-run" })).toBe(activity);
    expect(updateSessionDesktopToolActivity(activity, "codex-session", { type: "done", _nativeRunId: "older-run" })).toBe(activity);
    const completed = updateSessionDesktopToolActivity(activity, "codex-session", { type: "done", _nativeRunId: "cua-run" });
    expect(completed.has("codex-session")).toBe(false);
  });
});
