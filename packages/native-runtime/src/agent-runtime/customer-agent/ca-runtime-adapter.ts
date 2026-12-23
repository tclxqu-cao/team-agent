import {
  CaAgentClient, CaRpcError, type CaSessionSummary, type CaSession,
} from "ca-agent/sdk";
import { StaleSessionAnchorError, type AgentEvent, type Message, type SessionHistoryQuery } from "@agent/core";
import { RunEventRecovery, isEventDisconnect, eventDisconnect } from "../transport/run-event-recovery.js";
import { isTerminalEvent } from "../broker/session-state.js";
import { stageCaFiles } from "../attachments/prompt-file-attachments.js";
import { readPromptAttachments } from "@agent/core";
import { hostedCaUnavailable, parseHostedCaId, type HostedCaRequest } from "./hosted-ca-protocol.js";
import type { HostedCaRegistry } from "./hosted-ca-registry.js";
import { encodeUnifiedSessionId } from "../session/session-id.js";
import { RuntimeSessionError, type AgentRuntimeAdapter, type CreateRuntimeSessionOptions, type RuntimeQuestionAnswer, type RuntimeRunOptions, type UnifiedSessionDetail } from "../types.js";

function convertError(error: unknown): never {
  if (error instanceof RuntimeSessionError) throw error;
  if (error instanceof CaRpcError) {
    if (error.code === "STALE_SESSION_ANCHOR") throw new StaleSessionAnchorError();
    if (error.code === "SESSION_NOT_FOUND" || error.code === "SESSION_ALREADY_RUNNING" || error.code === "OPERATION_NOT_SUPPORTED") {
      throw new RuntimeSessionError(error.message, error.code);
    }
  }
  throw new RuntimeSessionError(error instanceof Error ? error.message : String(error), "RUNTIME_UNAVAILABLE");
}

function summary(session: CaSessionSummary) {
  return {
    id: encodeUnifiedSessionId("customer-agent", session.id),
    nativeSessionId: session.id,
    agentType: "customer-agent" as const,
    title: session.title,
    cwd: session.cwd,
    projectId: session.projectId,
    created: session.created,
    updated: session.updated,
    status: session.status,
    occupancy: session.activeRunId ? "owned-externally" as const : "available" as const,
    canResume: !session.activeRunId,
    canDelete: !session.activeRunId,
    sourceLabel: "CA Agent",
    nativeModelSelectionSupported: false,
  };
}

function detail(session: CaSession): UnifiedSessionDetail {
  return {
    ...summary(session),
    messages: session.messages as Message[],
    events: session.events as AgentEvent[],
    history: session.history as UnifiedSessionDetail["history"],
  };
}

export class CaRuntimeAdapter implements AgentRuntimeAdapter {
  readonly agentType = "customer-agent" as const;
  private readonly ownedRuns = new Set<string>();
  constructor(
    private readonly client = new CaAgentClient(),
    private readonly hosted?: HostedCaRegistry,
  ) {}

  private requireHosted(): HostedCaRegistry {
    if (!this.hosted) throw hostedCaUnavailable();
    return this.hosted;
  }

  private async hostedSession(id: string, summaryOnly: boolean): Promise<UnifiedSessionDetail | undefined> {
    const local = parseHostedCaId(id);
    if (!local) return undefined;
    const session = await this.requireHosted().request(local.scope, {
      method: "session", sessionId: local.sessionId, summary: summaryOnly,
    });
    if (!session || typeof session !== "object") {
      throw new RuntimeSessionError("CA session not found", "SESSION_NOT_FOUND");
    }
    return { ...session, id: encodeUnifiedSessionId(this.agentType, id), nativeSessionId: id };
  }

  async health() {
    try {
      const health = await this.client.health();
      return { agentType: this.agentType, available: Boolean(health.model), label: "CA Agent" };
    } catch {
      return { agentType: this.agentType, available: false, label: "CA Agent", error: "CA App Server is not running" };
    }
  }

  async getCapabilities() {
    return { promptFileAttachments: true };
  }

  async requestComposerPrediction(id: string, turnId: string): Promise<string | null> {
    const sessionId = parseHostedCaId(id)?.sessionId ?? id;
    // A previous App Server may still own live sessions. Never start or replace it for a suggestion.
    return this.client.requestComposerPrediction(sessionId, turnId).catch(() => null);
  }

  async discoverSessions() {
    try {
      return (await this.client.listSessions()).map(session => this.project(session));
    } catch (error) {
      if (["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
      return convertError(error);
    }
  }

  private project(session: CaSessionSummary) {
    const projected = summary(session);
    return this.ownedRuns.has(session.id) && session.activeRunId ? {
      ...projected, occupancy: "owned-by-customer-agent" as const, canResume: true,
    } : projected;
  }

  async create(options: CreateRuntimeSessionOptions) {
    try {
      await this.client.connectOrStart();
      return this.project(await this.client.createSession({
        title: options.title, cwd: options.cwd || process.cwd(), projectId: options.projectId,
      }));
    } catch (error) {
      return convertError(error);
    }
  }

  async getSession(id: string) { return this.getSessionPaged(id); }
  async getSessionPaged(id: string, query?: SessionHistoryQuery) {
    const hosted = await this.hostedSession(id, false);
    if (hosted) return hosted;
    try {
      const session = await this.client.getSession(id, query);
      return { ...detail(session), ...this.project(session) };
    } catch (error) {
      return convertError(error);
    }
  }

  async getSessionSummary(id: string) {
    const hosted = await this.hostedSession(id, true);
    if (hosted) return hosted;
    try {
      return this.project(await this.client.getSessionSummary(id));
    } catch (error) {
      return convertError(error);
    }
  }

  async renameSession(id: string, title: string) { await this.client.renameSession(id, title); }
  async delete(id: string) { await this.client.deleteSession(id); }
  async abort(id: string) {
    const local = parseHostedCaId(id);
    if (local) await this.requireHosted().request(local.scope, { method: "abort", sessionId: local.sessionId });
    else await this.client.abort(id);
  }

  async steer(id: string, input: string): Promise<boolean> {
    const local = parseHostedCaId(id);
    if (!local) throw new RuntimeSessionError("This runtime does not support mid-turn steering", "OPERATION_NOT_SUPPORTED");
    return await this.requireHosted().request(local.scope, { method: "steer", sessionId: local.sessionId, input }) === true;
  }

  questionRoute(id: string) {
    return this.hosted?.ownsQuestion(id) ? "native-with-receipt" as const : undefined;
  }

  async answerQuestion(id: string, answer: RuntimeQuestionAnswer) {
    if (this.hosted?.ownsQuestion(id)) {
      return this.hosted.answer({ method: "answer", questionId: id, answer });
    }
    return (await this.client.answer(id, answer.answer, answer.selectedIndices)).answered;
  }

  async *run(id: string, input: string, images?: string[], _agentIds?: string[], _agentName?: string, options?: RuntimeRunOptions): AsyncIterable<AgentEvent> {
    const local = parseHostedCaId(id);
    if (local) {
      const { hostedCaSignal, ...runOptions } = options ?? {};
      if (hostedCaSignal?.aborted) {
        yield { type: "turn_aborted" };
        return;
      }
      const request: Extract<HostedCaRequest, { method: "run" }> = {
        method: "run", sessionId: local.sessionId, input, images, agentIds: _agentIds, options: runOptions,
      };
      yield* this.requireHosted().run(local.scope, request);
      return;
    }
    let admitted = false;
    try {
      const attachments = readPromptAttachments(options?.attachments);
      const staged = attachments?.length ? await stageCaFiles(attachments) : undefined;
      const { runId } = await this.client.startRun({
        id, input, images,
        ...(staged ? { attachments: staged } : {}),
        permissionMode: options?.permissionMode, modelId: options?.model?.id,
        historyRecall: options?.historyRecall,
      });
      admitted = true;
      this.ownedRuns.add(id);
      yield* this.followRun(id, runId);
    } catch (error) {
      return convertError(error);
    } finally {
      if (admitted) this.ownedRuns.delete(id);
    }
  }

  private async *followRun(id: string, runId: string): AsyncIterable<AgentEvent> {
    const recovery = new RunEventRecovery("CA Agent");
    let cursor = 0;
    const open = (signal?: AbortSignal) => this.client.events(id, runId, cursor, signal)[Symbol.asyncIterator]();
    let iterator = open();
    try {
      while (true) {
        let next;
        try {
          next = await iterator.next();
          if (next.done) throw eventDisconnect("CA Agent");
        } catch (error) {
          if (!isEventDisconnect(error)) throw error;
          yield recovery.notice();
          next = await recovery.restore(async signal => {
            iterator = open(signal);
            const first = await iterator.next();
            if (first.done) throw eventDisconnect("CA Agent");
            return first;
          });
        }
        const { event, sequence } = next.value;
        if (sequence <= cursor) continue;
        if (sequence !== cursor + 1 || (event.turnId && event.turnId !== runId)) {
          throw new RuntimeSessionError("CA Agent 原任务的事件序号或轮次不匹配", "NATIVE_PROTOCOL_ERROR");
        }
        cursor = sequence;
        recovery.progress();
        yield event as AgentEvent;
        if (isTerminalEvent(event as AgentEvent)) return;
      }
    } finally {
      recovery.stop();
      await iterator.return?.();
    }
  }
}
