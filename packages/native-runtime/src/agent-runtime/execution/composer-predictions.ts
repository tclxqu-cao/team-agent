export const PREDICTION_TIMEOUT_MS = 29_000;
export const PREDICTION_PROMPT = [
  "Predict a single short message the user is most likely to type next in this conversation.",
  "Write in the user's language and voice. Output only that message, without quotes, labels or Markdown.",
  "Do not respond as the assistant, call tools, or carry out any action.",
  "Do not invent approvals, commitments or permission for sensitive actions.",
  "If there is no clear follow-up, output exactly NO_SUGGESTION.",
].join(" ");

type Generate = (signal: AbortSignal) => Promise<string | null>;

interface CompletedTurn {
  turnId: string;
  controller: AbortController;
  generate?: Generate;
  result?: Promise<string | null>;
}

/** Only completions observed on this connection may trigger sampling. Share one result across clients. */
export class ComposerPredictions {
  private readonly recent = new Map<string, CompletedTurn>();

  completed(sessionId: string, turnId: string, generate: Generate): void {
    if (!turnId || this.recent.get(sessionId)?.turnId === turnId) return;
    this.clear(sessionId);
    if (this.recent.size >= 64) this.clear(this.recent.keys().next().value!);
    this.recent.set(sessionId, { turnId, controller: new AbortController(), generate });
  }

  clear(sessionId: string): void {
    this.recent.get(sessionId)?.controller.abort();
    this.recent.delete(sessionId);
  }

  reset(): void {
    for (const id of this.recent.keys()) this.clear(id);
  }

  async request(sessionId: string, turnId: string): Promise<string | null> {
    const current = this.recent.get(sessionId);
    if (!current || current.turnId !== turnId) return null;
    if (current.generate) {
      current.result = this.collect(current.generate, current.controller.signal);
      // Release the provider's stream, even when the suggestion stays cached.
      current.generate = undefined;
    }
    const suggestion = await current.result;
    return this.recent.get(sessionId) === current ? suggestion ?? null : null;
  }

  private async collect(generate: Generate, signal: AbortSignal): Promise<string | null> {
    try {
      const text = (await generate(signal))?.trim();
      return text && text.length <= 600 && !/[\r\n]/.test(text) && text !== "NO_SUGGESTION" ? text : null;
    } catch {
      // A missing capability or a failed sample must never fail the user's turn.
      return null;
    }
  }
}
