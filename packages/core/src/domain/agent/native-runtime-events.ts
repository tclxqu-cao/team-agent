import type { AgentEvent, ReasoningSummarySection, RuntimeProgress } from "./entities.js";

/** Apply a replayed delta at its native offset without appending saved content again. */
export function mergeNativeTextDelta(text: string, delta: string, offset?: number): string {
  if (offset === undefined) return text + delta;
  if (offset < 0 || offset > text.length) return text;
  const overlap = Math.min(text.length - offset, delta.length);
  if (text.slice(offset, offset + overlap) !== delta.slice(0, overlap)) return text;
  return text + delta.slice(overlap);
}

export function mergeReasoningSummaryDelta(
  sections: ReasoningSummarySection[] | undefined,
  event: Extract<AgentEvent, { type: "reasoning_summary_delta" }>,
): ReasoningSummarySection[] {
  const current = sections ?? [];
  const index = current.findIndex((section) => (
    section.itemId === event.itemId && section.sectionIndex === event.sectionIndex
  ));
  const next = index < 0
    ? [...current, { itemId: event.itemId, sectionIndex: event.sectionIndex, text: mergeNativeTextDelta("", event.delta, event.nativeTextOffset) }]
    : current.map((section, sectionIndex) => sectionIndex === index
      ? { ...section, text: mergeNativeTextDelta(section.text, event.delta, event.nativeTextOffset) }
      : section);
  return next.sort((left, right) => left.sectionIndex - right.sectionIndex);
}

export function reduceRuntimeProgress(events: AgentEvent[]): RuntimeProgress[] {
  const progress = new Map<string, RuntimeProgress>();
  for (const event of events) {
    if (event.type === "runtime_progress") {
      const { type: _type, ...value } = event;
      progress.set(event.progressId, value);
      continue;
    }
    if (event.type === "done" || event.type === "turn_aborted" || event.type === "error") {
      progress.clear();
    }
  }
  return [...progress.values()];
}
