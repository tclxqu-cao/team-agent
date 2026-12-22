import { createHash } from "node:crypto";
import type { Worker } from "node:worker_threads";
import type { AgentType, Message } from "@agent/core";
import { isPersonalAgentSessionId } from "@agent/shared/contracts/personal-agent";

/** Only accepted submissions reach here. The worker owns all SQLite writes. */
export function updateSessionPreview(sessionId: string, input: string | null) {
  if (isPersonalAgentSessionId(sessionId) || (input !== null && (typeof input !== "string" || !input.trim()))) return;
  const worker = Reflect.get(globalThis, Symbol.for("agentroam.session-search.worker")) as Worker | undefined;
  try {
    worker?.postMessage({ type: "preview", sessionId, input: input?.trim().slice(0, 512) ?? null });
  } catch {
    // Losing the background worker must not fail an already accepted run or deletion.
  }
}

const observedAgents = new Set<AgentType>(["copilot", "deepseek-harness", "grok", "agy"]);

interface HistoryPage {
  id: string;
  agentType: AgentType;
  status: string;
  activeRun?: { running?: boolean } | null;
  messages?: Message[];
  history?: { revision?: string; olderCursor?: string | null; newerCursor?: string | null; nextCursor?: string | null; totalVisible?: number };
}

export function observeSessionSearchHistory(page: HistoryPage, latest = true) {
  if (!observedAgents.has(page.agentType) || page.status === "running" || page.activeRun?.running || !page.messages?.length) return;
  const worker = Reflect.get(globalThis, Symbol.for("agentroam.session-search.worker")) as Worker | undefined;
  if (!worker) return;
  setImmediate(() => {
    try {
      let remaining = 512 * 1024;
      let clipped = false;
      const fullPage = (!page.history || (
        !page.history.olderCursor && !page.history.newerCursor && !page.history.nextCursor
      )) && page.messages!.length <= 512;
      const messages = page.messages!.slice(0, 512).flatMap(message => {
        if ((message.role !== "user" && message.role !== "assistant") || !message.content?.trim()) return [];
        const text = message.content.slice(0, Math.max(0, remaining));
        remaining -= text.length;
        clipped ||= text.length !== message.content.length;
        if (!text) return [];
        const locator = message.historyId ?? message.presentation?.forkPoint?.messageId
          ?? createHash("sha256").update(message.role).update(text).digest("hex");
        return [{ role: message.role, name: message.name, text, locator }];
      });
      const stamp = createHash("sha256").update(JSON.stringify(messages)).digest("hex");
      worker.postMessage({ type: "observe", sessionId: page.id, key: messages[0]?.locator ?? "", stamp,
        latest: latest && !page.history?.newerCursor && !clipped && page.messages!.length <= 512,
        complete: fullPage && !clipped, messages });
    } catch {
      // Search must not interrupt ordinary history loading.
    }
  });
}
