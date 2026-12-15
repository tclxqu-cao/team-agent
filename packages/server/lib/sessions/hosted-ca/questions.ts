import type { AgentEvent, ISessionStore } from "@agent/core";
import type { AskUserRequest, AskUserResponse } from "ca-agent/host";
import type { HostedCaEvents } from "./events";

export class HostedCaQuestions {
  private readonly pendingQuestions = new Map<string, {
    sessionId: string;
    resolve: (answer: AskUserResponse) => void;
    reject: (error: Error) => void;
  }>();

  constructor(
    private readonly sessionStore: Pick<ISessionStore, "addEvent">,
    private readonly events: Pick<HostedCaEvents, "emit">,
  ) {}

  pendingIds(sessionId: string): Set<string> {
    return new Set([...this.pendingQuestions].filter(([, pending]) => pending.sessionId === sessionId).map(([id]) => id));
  }

  abort(sessionId?: string): void {
    for (const [questionId, pending] of this.pendingQuestions) {
      if (sessionId && pending.sessionId !== sessionId) continue;
      pending.reject(new Error("Agent aborted"));
      this.pendingQuestions.delete(questionId);
    }
  }

  /** Create a pending question and emit ask_user event to SSE subscribers */
  async createQuestion(
    request: AskUserRequest,
    sessionId: string,
  ): Promise<AskUserResponse> {
    const questionId = crypto.randomUUID();
    const event: AgentEvent = {
      type: "ask_user",
      questionId,
      question: request.question,
      options: request.options,
      fields: request.fields,
      multiSelect: request.multiSelect,
    };
    const response = new Promise<AskUserResponse>((resolve, reject) => {
      this.pendingQuestions.set(questionId, { resolve, reject, sessionId });
    });
    await this.sessionStore.addEvent(sessionId, event);
    this.events.emit(sessionId, event);
    return response;
  }

  /** Resolve a pending question — called from /api/agent/answer */
  answerQuestion(
    questionId: string,
    answer: string,
    selectedIndices?: number[],
  ): boolean {
    const pending = this.pendingQuestions.get(questionId);
    if (!pending) return false;
    this.pendingQuestions.delete(questionId);
    void this.sessionStore.addEvent(pending.sessionId, { type: "approval_resolved", questionId });
    pending.resolve({ answer, selectedIndices });
    return true;
  }
}
