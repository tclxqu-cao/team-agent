import type { AgentType, UnifiedSessionSummary } from "../../contracts/agent-api";

export async function requestEngineSwitch(sessionId: string, targetAgentType: AgentType, recoverMissing = false) {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/switch-engine`;
  const payload = JSON.stringify({ targetAgentType, ...(recoverMissing ? { recoverMissing: true } : {}) });
  let status: number;
  let rawBody: string;
  const shared = typeof window !== "undefined" ? window.sharedServiceApi : undefined;
  if (shared?.request) {
    const response = await shared.request(path, "POST", payload);
    status = response.status;
    rawBody = response.body;
  } else {
    const response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
      credentials: "same-origin",
    });
    status = response.status;
    rawBody = await response.text();
  }
  let body: {
    threadKey?: string;
    targetSession?: UnifiedSessionSummary;
    handoff?: { strategy?: "delta" | "full" } | null;
    error?: string;
  } = {};
  try { body = JSON.parse(rawBody) as typeof body; } catch { /* keep empty */ }
  if (status !== 202 || !body?.targetSession?.id) {
    throw new Error(body?.error || `切换失败（HTTP ${status}）`);
  }
  return { target: body.targetSession, threadKey: body.threadKey };
}
