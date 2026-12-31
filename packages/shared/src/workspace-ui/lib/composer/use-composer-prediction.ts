import { useConversationApi } from "../connection/ConversationApiContext";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { followUpFromReply } from "./composer-prediction";

interface PredictionTurn {
  sessionId: string;
  turnId: string;
  reply: string;
  localOnly?: boolean;
}

export function useComposerPrediction(sessionId: string | null, eligible: boolean, latestTurnId?: string) {
  const conversationApi = useConversationApi();
  const [live, setLive] = useState<PredictionTurn | null>(null);
  const [result, setResult] = useState<{ turn: PredictionTurn; text: string | null } | null>(null);
  const dismissed = useRef(new Map<string, string>());
  // A re-opened chat may have missed the live done event. Only ask the
  // broker for that exact turn. Do not infer suggestions from old text.
  const restored = useMemo<PredictionTurn | null>(() => sessionId && latestTurnId
    ? { sessionId, turnId: latestTurnId, reply: "" } : null, [sessionId, latestTurnId]);
  const turn = live?.sessionId === sessionId && (!restored || restored.turnId === live.turnId) ? live : restored;

  useEffect(() => {
    setLive(previous => previous?.sessionId === sessionId ? previous : null);
  }, [sessionId]);

  useEffect(() => {
    if (!turn || !eligible || result?.turn === turn || dismissed.current.get(turn.sessionId) === turn.turnId) return;
    const controller = new AbortController();
    const prediction = turn.localOnly ? null
      : conversationApi?.requestComposerPrediction?.(turn.sessionId, turn.turnId, controller.signal);
    void Promise.resolve(prediction).catch(() => null).then(text => {
      if (controller.signal.aborted || dismissed.current.get(turn.sessionId) === turn.turnId) return;
      setResult({ turn, text: text || followUpFromReply(turn.reply) });
    });
    return () => controller.abort();
  }, [turn, eligible, result]);

  return {
    text: eligible && turn && result?.turn === turn ? result.text : null,
    offer: (next: PredictionTurn) => {
      setLive(previous => previous?.sessionId === next.sessionId && previous.turnId === next.turnId ? previous : next);
    },
    dismiss: useCallback(() => {
      if (!turn) return;
      const recent = dismissed.current;
      recent.delete(turn.sessionId);
      if (recent.size >= 64) recent.delete(recent.keys().next().value!);
      recent.set(turn.sessionId, turn.turnId);
      setLive(null);
      setResult(null);
    }, [turn]),
  };
}
