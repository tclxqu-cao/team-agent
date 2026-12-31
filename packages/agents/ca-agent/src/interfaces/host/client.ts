import { request, type ClientRequest, type IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import type { AgentEvent, AgentRunOptions, IAgentLoop } from "@agent/core";
import { isCaRunTerminal, withCaTurnEvents } from "../../application/run/turn-events.js";
import { CaAgentClient, CaRpcError } from "../sdk/index.js";
import { readAccessToken } from "../protocol/local-auth.js";
import { caDataDirectory, caSocketPath } from "../protocol/local-address.js";
import { hostFrame, hostFrames, type HostInvoke, type HostRun, type HostResponse } from "../protocol/host-run.js";

export type HostRunPorts = (call: HostInvoke, signal: AbortSignal) => Promise<unknown>;

const clients = new Map<string, CaAgentClient>();

function hostClient(): CaAgentClient {
  const directory = caDataDirectory();
  const existing = clients.get(directory);
  if (existing) return existing;
  const client = new CaAgentClient(directory);
  clients.set(directory, client);
  return client;
}

/** A gateway-facing handle. The handle owns a connection, not an engine. */
export class CaHostRun implements IAgentLoop {
  private outgoing?: ClientRequest;
  private readonly controller = new AbortController();

  constructor(
    private readonly makeRun: (input: string, sessionId: string, images?: string[], attachments?: HostRun["attachments"]) => HostRun,
    private readonly invoke: HostRunPorts,
    private readonly client = hostClient(),
  ) {}

  run(input: string, sessionId: string, images?: string[], options?: AgentRunOptions): AsyncIterable<AgentEvent> {
    const turnId = options?.turnId ?? randomUUID();
    return withCaTurnEvents(this.runRemote(input, sessionId, turnId, images, options?.attachments), turnId, sessionId);
  }

  private async *runRemote(input: string, sessionId: string, turnId: string, images?: string[], attachments?: HostRun["attachments"]): AsyncIterable<AgentEvent> {
    const signal = this.controller.signal;
    let response: IncomingMessage | undefined;
    try {
      if (signal.aborted) { yield { type: "turn_aborted" }; return; }
      await this.client.connectOrStart();
      if (signal.aborted) { yield { type: "turn_aborted" }; return; }
      const health = await this.client.health();
      if (!health.hostRuns) {
        throw new CaRpcError("INCOMPATIBLE_PROTOCOL", "Restart CA App Server with the version bundled with this AgentRoam installation");
      }
      const directory = this.client.dataDirectory;
      const token = await readAccessToken(directory);
      const run = this.makeRun(input, sessionId, images, attachments);
      if (run.model?.provider === "magpie" && !health.magpieProvider) {
        // Existing CA App Servers already speak the gateway's OpenAI-compatible protocol.
        run.model = { ...run.model, provider: "openai" };
      }
      const frame = hostFrame({ type: "start", run: { ...run, turnId } });
      response = await new Promise<IncomingMessage>((resolve, reject) => {
        const outgoing = request({
          socketPath: caSocketPath(directory), path: "/run/host", method: "POST",
          headers: { Authorization: "Bearer " + token, "Content-Type": "application/x-ndjson" },
        }, resolve);
        this.outgoing = outgoing;
        outgoing.once("error", reject);
        outgoing.write(frame);
        if (signal.aborted) this.cancelRequest();
      });
      if (response.statusCode !== 200) {
        const buffers: Buffer[] = [];
        for await (const chunk of response) buffers.push(chunk);
        const error = JSON.parse(Buffer.concat(buffers).toString("utf8"));
        throw new CaRpcError(error.code, error.message);
      }
      for await (const message of hostFrames<HostResponse>(response)) {
        if (message.type === "event") {
          yield message.event;
          if (isCaRunTerminal(message.event)) return;
        } else {
          // A tool can wait for a user answer while other events continue flowing.
          void this.reply(message, signal);
        }
      }
      if (signal.aborted) yield { type: "turn_aborted" };
      else throw new CaRpcError("RUNTIME_INTERRUPTED", "CA App Server disconnected during a run");
    } catch (error) {
      if (signal.aborted) { yield { type: "turn_aborted" }; return; }
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (response?.statusCode === 200 && (code === "ECONNRESET" || code === "ERR_STREAM_PREMATURE_CLOSE")) {
        throw new CaRpcError("RUNTIME_INTERRUPTED", "CA App Server disconnected during a run");
      }
      throw error;
    } finally {
      this.controller.abort();
      this.outgoing?.end();
      response?.destroy();
      this.outgoing = undefined;
    }
  }

  private async reply(message: HostInvoke, signal: AbortSignal) {
    try {
      const value = await this.invoke(message, signal);
      if (!signal.aborted) this.outgoing?.write(hostFrame({ type: "reply", id: message.id, value }));
    } catch (error) {
      if (!signal.aborted) this.outgoing?.write(hostFrame({
        type: "reply", id: message.id, error: error instanceof Error ? error.message : String(error),
      }));
    }
  }

  private cancelRequest() {
    if (this.outgoing && !this.outgoing.writableEnded) this.outgoing.end(hostFrame({ type: "cancel" }));
  }

  abort() {
    this.controller.abort();
    this.cancelRequest();
  }
}
