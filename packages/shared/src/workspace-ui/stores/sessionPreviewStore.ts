import { sessionPreviewText, type CatalogSession } from "@agent/core/browser";
import { create } from "zustand";
import { isPersonalAgentSessionId } from "../../contracts/personal-agent";

type Preview = { text: string; messageId?: string };

// Only unconfirmed previews live here. Never put message text in the persisted sidebar cache.
export const useSessionPreviews = create<ReadonlyMap<string, Preview>>(() => new Map());

export function showSentPreview(sessionId: string, input: string, messageId?: string) {
  if (isPersonalAgentSessionId(sessionId)) return;
  showInputPreview(sessionId, input, messageId);
}

export function showBotMainPreview(mainSessionId: string, sessionId: string, input: string, messageId?: string) {
  if (sessionId !== mainSessionId || !isPersonalAgentSessionId(sessionId)) return;
  showInputPreview(sessionId, input, messageId);
}

function showInputPreview(sessionId: string, input: string, messageId?: string) {
  const text = sessionPreviewText(input);
  if (!text) return;
  const next = new Map(useSessionPreviews.getState());
  next.delete(sessionId);
  next.set(sessionId, { text, messageId });
  if (next.size > 256) next.delete(next.keys().next().value!);
  useSessionPreviews.setState(next, true);
}

export function reviseSentPreview(sessionId: string, messageId: string, replacement?: string) {
  const current = useSessionPreviews.getState();
  if (current.get(sessionId)?.messageId !== messageId) return;
  if (replacement) return showInputPreview(sessionId, replacement, messageId);
  const next = new Map(current);
  next.delete(sessionId);
  useSessionPreviews.setState(next, true);
}

export function confirmSentPreviews(rows: readonly Pick<CatalogSession, "id" | "lastUserMessage">[]) {
  const current = useSessionPreviews.getState();
  if (!current.size) return;
  let next: Map<string, Preview> | undefined;
  // Activity timestamps can advance while the preview index still has the previous turn.
  for (const row of rows) {
    if (row.lastUserMessage && row.lastUserMessage === current.get(row.id)?.text) {
      (next ??= new Map(current)).delete(row.id);
    }
  }
  if (next) useSessionPreviews.setState(next, true);
}
