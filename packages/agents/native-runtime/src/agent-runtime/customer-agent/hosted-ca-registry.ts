import { randomUUID } from "node:crypto";
import type { AgentEvent } from "@agent/core";
import { AsyncEventQueue } from "../transport/async-event-queue.js";
import { RuntimeSessionError } from "../types.js";
import { toBrokerError } from "../broker/protocol.js";
import { hostedCaUnavailable, type HostedCaRequest, type HostedCaResponse } from "./hosted-ca-protocol.js";

type CloseHost = () => void;
type SendRequest = (request: HostedCaRequest & { id: string }) => void;
type PendingRequest = (response: HostedCaResponse) => void;

class HostedCaConnection {
  private readonly pending = new Map<string, PendingRequest>();
  private closed = false;
  constructor(private readonly send: SendRequest) {}

  request(request: HostedCaRequest, onEvent?: (event: AgentEvent) => void) {
    return new Promise<Extract<HostedCaResponse, { type: "result" }>["result"]>((resolve, reject) => {
      if (this.closed) { reject(hostedCaUnavailable()); return; }
      const id = randomUUID();
      this.pending.set(id, (response) => {
        if (response.type === "event") { onEvent?.(response.event); return; }
        this.pending.delete(id);
        if (response.type === "error") {
          reject(toBrokerError(response.error));
        } else resolve(response.result);
      });
      try { this.send({ ...request, id }); }
      catch (error) { this.pending.delete(id); reject(error); }
    });
  }

  receive(response: HostedCaResponse): void {
    this.pending.get(response.id)?.(response);
  }

  close(): void {
    this.closed = true;
    for (const [id, pending] of this.pending) {
      const error = hostedCaUnavailable();
      pending({ id, type: "error", error: { message: error.message, code: error.code } });
    }
  }
}

export class HostedCaRegistry {
  private readonly hosts = new Map<string, { connection: HostedCaConnection; disconnect: CloseHost }>();
  private readonly questions = new Map<string, HostedCaConnection>();

  attach(scope: string, send: SendRequest, disconnect: CloseHost) {
    if (this.hosts.has(scope)) {
      throw new RuntimeSessionError("此 CA 数据目录已有运行宿主", "SESSION_OCCUPIED");
    }
    const connection = new HostedCaConnection(send);
    this.hosts.set(scope, { connection, disconnect });
    return {
      receive: (response: HostedCaResponse) => connection.receive(response),
      close: () => {
        if (this.hosts.get(scope)?.connection === connection) this.hosts.delete(scope);
        connection.close();
      },
    };
  }

  close(): void {
    for (const host of this.hosts.values()) host.disconnect();
  }

  private connection(scope: string): HostedCaConnection {
    const host = this.hosts.get(scope);
    if (!host) throw hostedCaUnavailable();
    return host.connection;
  }

  request(scope: string, request: HostedCaRequest) {
    return this.connection(scope).request(request);
  }

  ownsQuestion(questionId: string): boolean { return this.questions.has(questionId); }

  async answer(request: Extract<HostedCaRequest, { method: "answer" }>): Promise<boolean> {
    const host = this.questions.get(request.questionId);
    if (!host) return false;
    const answered = await host.request(request) === true;
    if (answered) this.questions.delete(request.questionId);
    return answered;
  }

  async *run(scope: string, request: Extract<HostedCaRequest, { method: "run" }>): AsyncIterable<AgentEvent> {
    const host = this.connection(scope);
    const queue = new AsyncEventQueue<AgentEvent>();
    const questions = new Set<string>();
    let failure: unknown;
    void host.request(request, (event) => {
      if (event.type === "ask_user") {
        questions.add(event.questionId);
        this.questions.set(event.questionId, host);
      }
      queue.push(event);
    }).catch(error => { failure = error; }).finally(() => queue.close());
    try {
      yield* queue;
      if (failure) throw failure;
    } finally {
      for (const id of questions) this.questions.delete(id);
    }
  }
}
