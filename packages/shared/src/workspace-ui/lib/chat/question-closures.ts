import { useConversationApi } from "../connection/ConversationApiContext";
import { create } from "zustand";
import { useEffect } from "react";
import type { SessionHistoryDetail } from "../session-history/session-history";

// The Bot and source conversation have separate stores and can live in separate
// frames. The answer API routes by question ID, not by the displayed session.
type Closure = "dismissed" | "failed" | "resolved";
const storageKey = "agentroam.question-closures.v1";
const limit = 256;

function readClosures(): Map<string, Closure> {
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (Array.isArray(rows)) {
      return new Map(rows.slice(-limit).filter(row => Array.isArray(row)
        && typeof row[0] === "string" && ["dismissed", "failed", "resolved"].includes(row[1])));
    }
  } catch { /* Storage may be unavailable in an embedded workspace. */ }
  return new Map();
}

export const useQuestionClosures = create<ReadonlyMap<string, Closure>>(() => readClosures());

export function setQuestionClosure(id: string, status: Closure | null) {
  const current = useQuestionClosures.getState();
  // A late HTTP failure must not overwrite an authoritative receipt.
  if (!id || current.get(id) === "resolved" || (current.get(id) ?? null) === status) return;
  const next = new Map(current);
  next.delete(id);
  if (status) next.set(id, status);
  if (next.size > limit) next.delete(next.keys().next().value!);
  useQuestionClosures.setState(next, true);
  // Only identifiers and close states, never the answer or the question text.
  try { localStorage.setItem(storageKey, JSON.stringify([...next])); } catch { /* in-memory fallback */ }
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    if (event.key === storageKey) useQuestionClosures.setState(readClosures(), true);
  });
}

// While a Bot owns a live run, normal history following is suspended. Check
// only the outstanding IDs for receipts missed during a disconnect or tab switch.
export function useBotQuestionSync(sessionId: string | null, ids: string[]) {
  const conversationApi = useConversationApi();
  const pending = JSON.stringify(ids);
  useEffect(() => {
    const api = conversationApi;
    if (!sessionId || !api || pending === "[]") return;
    const expected = new Set<string>(JSON.parse(pending));
    const controller = new AbortController();
    let reading = false;
    const check = async () => {
      if (reading || document.hidden) return;
      reading = true;
      try {
        const detail = await api.getSession(sessionId, { view: "core", limit: 16 },
          { signal: controller.signal }) as SessionHistoryDetail | null;
        if (controller.signal.aborted || !detail || (detail.id && detail.id !== sessionId)) return;
        for (const event of detail.events ?? []) {
          if (event.type === "approval_resolved" && event.questionId && expected.has(event.questionId)) {
            setQuestionClosure(event.questionId, "resolved");
          }
        }
        for (const row of detail.messages ?? []) {
          const question = row.presentation?.question;
          if (question && expected.has(question.questionId) && (question.status === "answered" || question.status === "cancelled")) {
            setQuestionClosure(question.questionId, "resolved");
          }
        }
      } catch { /* A failed read or missing row is not proof of an answer. */ }
      finally { reading = false; }
    };
    void check();
    const timer = window.setInterval(check, 5000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [sessionId, pending]);
}
