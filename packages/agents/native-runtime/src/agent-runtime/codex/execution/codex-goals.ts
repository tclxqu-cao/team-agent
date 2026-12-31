import { asRecord } from "../transport/codex-errors.js";

type CodexGoalStatus = "active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" | "complete";

export interface CodexGoalTerminalState {
  status: Exclude<CodexGoalStatus, "active"> | "cleared";
}

export function readCodexGoalStatus(value: unknown): CodexGoalStatus | null {
  const status = asRecord(value).status;
  return status === "active"
    || status === "paused"
    || status === "blocked"
    || status === "usageLimited"
    || status === "budgetLimited"
    || status === "complete"
    ? status
    : null;
}

export function codexGoalTerminalMessage(status: Exclude<CodexGoalTerminalState["status"], "complete">): string {
  switch (status) {
    case "paused": return "Codex goal was paused.";
    case "blocked": return "Codex goal is blocked.";
    case "usageLimited": return "Codex goal stopped because the usage limit was reached.";
    case "budgetLimited": return "Codex goal stopped because the token budget was reached.";
    case "cleared": return "Codex goal was cleared.";
  }
}
