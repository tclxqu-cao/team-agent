import type { BrowserLiveSession } from "@agent/shared/contracts/agent-api";

export const STATE_LABELS: Record<BrowserLiveSession["state"], string> = {
  "agent-controlled": "Agent 操作中",
  "handoff-requested": "正在交接",
  "user-controlled": "你正在操作",
  "return-requested": "正在归还",
  resyncing: "Agent 正在同步页面",
};

export const QUALITY_LABELS: Record<string, string> = { smooth: "流畅", hd: "高清", original: "原画" };

export function backendLabel(backend: BrowserLiveSession["backend"]): string {
  if (backend === "desktop") return "桌面屏幕";
  return backend === "ego-browser" ? "ego-browser" : "内置 Browser";
}

export function selectBrowserLiveSessionId(
  current: string | null,
  sessions: BrowserLiveSession[],
  agentSessionId?: string,
): string | null {
  if (current) return current;
  return sessions.find((session) => session.agentSessionId === agentSessionId)?.id
    ?? sessions[0]?.id
    ?? null;
}

/** A ready screen that is read-only because control still belongs to the Agent. */
export function shouldOfferVisualTakeover(session: BrowserLiveSession | null): boolean {
  return Boolean(
    session
    && session.availability === "ready"
    && !session.isController
    && !session.controlledByAnotherViewer
    && (session.state === "agent-controlled" || session.state === "handoff-requested"),
  );
}

export function remoteShortcutModifier(session: Pick<BrowserLiveSession, "backend" | "platform"> | null): "Meta" | "Control" {
  return session?.backend === "desktop" && session.platform === "darwin" ? "Meta" : "Control";
}
