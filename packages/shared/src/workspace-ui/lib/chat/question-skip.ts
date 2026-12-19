import type { AgentType } from "@agent/core/browser";
import type { ChatMessage } from "../../stores/agentStore";

type Question = NonNullable<ChatMessage["askUser"]>;
type Skip = { answer: string; indices?: number[] };

function isZCodeInput(id: string): boolean {
  try {
    const data = id.split(":")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(data))[1] === "interaction/requestUserInput";
  } catch { return false; }
}

/** Some adapters also use ask_user for tool permissions and credential forms. */
export function questionSkip(card: Question, engine?: AgentType): Skip | undefined {
  const { questionId: id, options = [] } = card;
  if (!id || card.answered || card.cancelled || card.fields?.length) return;
  if (id.startsWith("acp-question:")) {
    // ACP cancellation (-1) would cancel all questions in the group.
    const skip = options.findIndex(option => option.label === "跳过" && option.description === "不提交此字段");
    if (skip >= 0) return { answer: "跳过", indices: [skip] };
  }
  if (card.allowFreeText === false || id.startsWith("acp-permission:") || id.startsWith("qoder-permission:")) return;
  const labels = options.map(option => option.label);
  if ((labels.includes("允许一次") && labels.includes("拒绝"))
    || (labels.includes("Allow once") && labels.includes("Deny"))) return;
  if (id.startsWith("copilot:") && (labels.includes("确认") && labels.includes("取消")
    || options.some(option => ["approve", "deny"].includes(option.description)))) return;
  if (id.startsWith("zcode-interaction:") && !isZCodeInput(id)) return;
  if (id.startsWith("native:") && !id.includes(":async:") && engine !== "codex") return;
  if (engine === "claude-code" || engine === "qoder") return;
  return { answer: "跳过此问题" };
}
