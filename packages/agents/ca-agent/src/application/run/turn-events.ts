import type { AgentEvent } from "@agent/core";

export function isCaRunTerminal(event: AgentEvent) {
  return event.type === "done" || event.type === "error" || event.type === "turn_aborted";
}

/** Terminal consumers stop reading at the first result, so close the turn first. */
export async function* withCaTurnEvents(
  events: AsyncIterable<AgentEvent>,
  turnId: string,
  sessionId: string,
): AsyncGenerator<AgentEvent> {
  yield { type: "turn_start", turnId, sessionId };
  const end: AgentEvent = { type: "turn_end", turnId, sessionId };
  let ended = false;
  try {
    for await (const event of events) {
      if (event.type === "turn_start" || event.type === "turn_end") continue;
      if (!ended && isCaRunTerminal(event)) {
        ended = true;
        yield end;
      }
      yield { ...event, turnId };
    }
  } catch (error) {
    if (!ended) yield end;
    throw error;
  }
  if (!ended) yield end;
}
