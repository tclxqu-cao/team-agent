import { randomUUID } from "node:crypto";
import {
  ComposerPredictions,
  isToolPermissionMode,
  paginateSessionHistory,
  type AgentEvent,
  type IAgentLoop,
  type IModelProvider,
  type ISessionStore,
  type Message,
  type Session,
  type SessionHistoryQuery,
  type SessionSummary,
} from "@agent/core";
import type { AskUserResponse } from "../../domain/run/user-question.js";
import { CaAgentFault } from "../../domain/run/fault.js";
import type { CaModelSettings, CaRunRequest } from "../../domain/run/input.js";
import type { CaSessionSummary } from "../../domain/session/summary.js";
import { isCaRunTerminal } from "./turn-events.js";
import { withComposerPrediction } from "./composer-prediction.js";

type Sequenced = { sequence: number; event: AgentEvent };
type Turn = {
  id: string;
  sessionId: string;
  events: Sequenced[];
  listeners: Set<() => void>;
  finished: boolean;
  cancelled: boolean;
  agent?: IAgentLoop & { modelProvider?: IModelProvider; dispose?(): Promise<void> };
};
type CaSessionStorage = ISessionStore & { getSummary(id: string): Promise<SessionSummary | null> };

type Question = { turn: Turn; answer: (answer: AskUserResponse) => void };
export type BuildCaAgent = (session: Session, model: CaModelSettings, request: CaRunRequest, ask: (event: Extract<AgentEvent, { type: "ask_user" }>) => Promise<AskUserResponse>) => Promise<NonNullable<Turn["agent"]>>;

export class CaAgentService {
  readonly predictions = new ComposerPredictions();
  private readonly active = new Map<string, Turn>();
  private readonly finished = new Map<string, Turn>();
  private readonly questions = new Map<string, Question>();

  constructor(
    private readonly sessions: CaSessionStorage,
    private readonly readModel: () => Promise<CaModelSettings | null>,
    private readonly buildAgent: BuildCaAgent,
  ) {}

  async modelInfo() {
    const model = await this.readModel();
    return model ? { id: model.modelId, provider: model.provider } : null;
  }

  private summary(session: SessionSummary): CaSessionSummary {
    const turn = this.active.get(session.id);
    return {
      id: session.id,
      title: session.title,
      cwd: typeof session.metadata.cwd === "string" ? session.metadata.cwd : "",
      projectId: typeof session.metadata.platformProjectId === "string" ? session.metadata.platformProjectId : undefined,
      created: session.created,
      updated: session.updated,
      status: turn ? "running" : session.status === "completed" ? "completed" : ["active", "failed"].includes(session.status) ? "failed" : "idle",
      activeRunId: turn?.id,
    };
  }

  async list() {
    const sessions = await (this.sessions.listSummaries ? this.sessions.listSummaries() : this.sessions.list());
    return sessions.map(session => this.summary(session));
  }

  async create(title: string, cwd: string, projectId?: string) {
    const now = new Date().toISOString();
    const session = await this.sessions.create({
      id: randomUUID(), title, projectId: "", created: now, updated: now,
      status: "idle", messages: [], events: [], metadata: { cwd, platformProjectId: projectId },
    });
    return this.summary(session);
  }

  private async get(id: string) {
    const session = await this.sessions.get(id);
    if (!session) throw new CaAgentFault("SESSION_NOT_FOUND", "CA session does not exist");
    return session;
  }

  async readSummary(id: string) {
    const summary = await this.sessions.getSummary(id);
    if (!summary) throw new CaAgentFault("SESSION_NOT_FOUND", "CA session does not exist");
    return this.summary(summary);
  }

  async read(id: string, query?: SessionHistoryQuery) {
    const session = await this.get(id);
    return {
      ...this.summary(session),
      ...(query ? paginateSessionHistory(session.messages, session.events, query) : { messages: session.messages, events: session.events }),
    };
  }

  async rename(id: string, title: string) {
    await this.get(id);
    return this.summary(await this.sessions.update(id, { title }));
  }

  async delete(id: string) {
    if (this.active.has(id)) throw new CaAgentFault("SESSION_ALREADY_RUNNING", "CA session is running");
    await this.sessions.delete(id);
    this.predictions.clear(id);
  }

  async start(request: CaRunRequest) {
    const session = await this.get(request.id);
    const settings = await this.readModel();
    if (!settings) throw new CaAgentFault("RUNTIME_UNAVAILABLE", "Configure a CA model with ca-agent configure");
    if (this.active.has(request.id)) throw new CaAgentFault("SESSION_ALREADY_RUNNING", "CA session is running");
    const turn: Turn = { id: randomUUID(), sessionId: request.id, events: [], listeners: new Set(), finished: false, cancelled: false };
    this.active.set(request.id, turn);
    this.predictions.clear(request.id);
    void this.execute(turn, session, { ...settings, modelId: request.modelId || settings.modelId }, {
      ...request, permissionMode: isToolPermissionMode(request.permissionMode) ? request.permissionMode : "request-approval",
    });
    return { runId: turn.id };
  }

  private async execute(turn: Turn, session: Session, model: CaModelSettings, request: CaRunRequest) {
    let outcome: Session["status"] = "failed";
    let ending: AgentEvent | undefined;
    let started = false;
    let assistant: Message = { role: "assistant", content: "" };
    const toolNames = new Map<string, string>();
    const flush = async () => {
      if (assistant.content || assistant.toolCalls?.length) await this.sessions.addMessage(session.id, assistant);
      assistant = { role: "assistant", content: "" };
    };
    const publish = async (event: AgentEvent) => {
      await this.sessions.addEvent(session.id, event);
      turn.events.push({ sequence: turn.events.length + 1, event });
      for (const notify of turn.listeners) notify();
    };
    try {
      await this.sessions.update(session.id, { status: "active" });
      await this.sessions.addMessage(session.id, {
        role: "user", content: request.input,
        ...(request.images?.length ? { presentation: {
          attachments: request.images.map((dataUrl, i) => ({ type: "image", name: "image-" + (i + 1), dataUrl })),
        } } : {}),
      });
      await publish({ type: "turn_start", turnId: turn.id, sessionId: session.id });
      started = true;
      if (turn.cancelled) {
        ending = { type: "turn_aborted" };
        outcome = "aborted";
        return;
      }
      turn.agent = await this.buildAgent(session, model, request, async event => {
        let resolveAnswer!: (answer: AskUserResponse) => void;
        const answer = new Promise<AskUserResponse>(resolve => { resolveAnswer = resolve; });
        this.questions.set(event.questionId, { turn, answer: resolveAnswer });
        try {
          await publish({ ...event, turnId: turn.id });
          if (turn.cancelled) this.answer(event.questionId, { answer: "" });
          return await answer;
        } finally {
          this.questions.delete(event.questionId);
        }
      });
      if (!turn.cancelled) {
        const promptAttachments = request.attachments?.map(attachment => ({
          name: attachment.name,
          mimeType: attachment.mimeType,
          data: attachment.data ?? "",
          ...(attachment.localPath ? { localPath: attachment.localPath } : {}),
        }));
        for await (const event of turn.agent.run(request.input, session.id, request.images, { turnId: turn.id, attachments: promptAttachments })) {
          if (event.type === "turn_start" || event.type === "turn_end") continue;
          if (isCaRunTerminal(event)) {
            ending = event;
            break;
          }
          if (event.type === "text_chunk") assistant.content += event.text;
          if (event.type === "tool_call") {
            assistant.toolCalls = [...(assistant.toolCalls ?? []), event.toolCall];
            toolNames.set(event.toolCall.id, event.toolCall.name);
          }
          if (event.type === "tool_result") {
            await flush();
            await this.sessions.addMessage(session.id, {
              role: "tool", content: event.result.content, toolCallId: event.result.toolCallId,
              name: toolNames.get(event.result.toolCallId), isError: event.result.isError,
            });
          }
          await publish({ ...event, turnId: turn.id });
        }
      }
      if (turn.cancelled && ending?.type !== "turn_aborted") ending = { type: "turn_aborted" };
      if (ending?.type === "done") {
        if (!assistant.content) assistant.content = ending.finalText;
        ending = withComposerPrediction(this.predictions, turn.agent?.modelProvider, session.id, request.input, {
          ...ending, turnId: turn.id,
        });
        if (ending.composerTurnId) assistant.presentation = { composerTurnId: ending.composerTurnId };
        outcome = "completed";
      } else if (ending?.type === "turn_aborted") outcome = "aborted";
    } catch (error) {
      if (turn.cancelled) {
        ending = { type: "turn_aborted" };
        outcome = "aborted";
      } else {
        ending = { type: "error", message: error instanceof Error ? error.message : String(error) };
      }
    } finally {
      await turn.agent?.dispose?.().catch(() => undefined);
      const end: AgentEvent = { type: "turn_end", turnId: turn.id, sessionId: session.id };
      let finalEvent: AgentEvent = { ...(ending ?? { type: "error", message: "CA run ended without a result" }), turnId: turn.id };
      try {
        await flush();
        await this.sessions.update(session.id, { status: outcome });
        if (started) await this.sessions.addEvent(session.id, end);
        await this.sessions.addEvent(session.id, finalEvent);
      } catch (error) {
        this.predictions.clear(session.id);
        finalEvent = { type: "error", turnId: turn.id, message: error instanceof Error ? error.message : "Could not save the CA run" };
      }
      if (started) turn.events.push({ sequence: turn.events.length + 1, event: end });
      turn.events.push({ sequence: turn.events.length + 1, event: finalEvent });
      turn.finished = true;
      this.active.delete(session.id);
      this.finished.set(turn.id, turn);
      if (this.finished.size > 32) this.finished.delete(this.finished.keys().next().value!);
      for (const notify of turn.listeners) notify();
    }
  }

  answer(questionId: string, response: AskUserResponse): boolean {
    const question = this.questions.get(questionId);
    if (!question) return false;
    this.questions.delete(questionId);
    question.answer(response);
    return true;
  }

  abort(sessionId: string) {
    const turn = this.active.get(sessionId);
    if (!turn) return;
    turn.cancelled = true;
    turn.agent?.abort();
    for (const [id, question] of this.questions) {
      if (question.turn === turn) this.answer(id, { answer: "" });
    }
  }

  async *events(sessionId: string, runId: string, after = 0, signal?: AbortSignal): AsyncIterable<Sequenced> {
    const active = this.active.get(sessionId);
    const turn = active?.id === runId ? active : this.finished.get(runId);
    if (!turn || turn.sessionId !== sessionId) throw new CaAgentFault("RUN_NOT_FOUND", "CA run does not exist");
    let cursor = after;
    while (!signal?.aborted) {
      while (cursor < turn.events.length) {
        const event = turn.events[cursor++];
        yield event;
      }
      if (turn.finished) return;
      await new Promise<void>(resolve => {
        const settle = () => {
          turn.listeners.delete(settle);
          signal?.removeEventListener("abort", settle);
          resolve();
        };
        turn.listeners.add(settle);
        signal?.addEventListener("abort", settle, { once: true });
        if (signal?.aborted) settle();
      });
    }
  }
}
