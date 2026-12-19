import type { SessionActivity } from "@agent/core/browser";
import type { ChatMessage } from "../../stores/agentStore";

export function hasPendingSessionQuestion(messages: readonly Pick<ChatMessage, "askUser">[], closed?: ReadonlyMap<string, unknown>): boolean {
  return messages.some(({ askUser }) => askUser && !askUser.answered && !askUser.cancelled && !closed?.has(askUser.questionId));
}

export type SidebarSessionVisualState =
  | "needs-input"
  | "running"
  | "completed"
  | "stale"
  | "error";

export function getSidebarSessionVisualState(activity: SessionActivity): SidebarSessionVisualState {
  if (activity === "idle") return "completed";
  return activity;
}

export function sessionCompletedAt(session: { status?: string; updated?: string; completedAt?: string }): string | undefined {
  return session.completedAt ?? (session.status === "completed" ? session.updated : undefined);
}

export const SIDEBAR_SESSION_STATUS_LABELS: Record<SidebarSessionVisualState, string> = {
  "needs-input": "需要输入",
  running: "运行中",
  completed: "执行完成",
  stale: "状态待刷新",
  error: "执行错误",
};
