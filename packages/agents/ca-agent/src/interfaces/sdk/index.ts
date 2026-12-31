import { spawn } from "node:child_process";
import { request, type IncomingMessage } from "node:http";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  CA_PROTOCOL_VERSION, type CaHistoryQuery, type CaModelSettings, type CaRunEvent,
  type CaRunRequest, type CaSession, type CaSessionSummary,
} from "../protocol/contract.js";
import { caDataDirectory, caSocketPath } from "../protocol/local-address.js";
import { readAccessToken } from "../protocol/local-auth.js";

export type { CaEvent, CaHistoryQuery, CaRunEvent, CaRunRequest, CaSession, CaSessionSummary, CaModelSettings } from "../protocol/contract.js";

export class CaRpcError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "CaRpcError";
  }
}

async function decode<T>(response: IncomingMessage): Promise<T> {
  const parts: Buffer[] = [];
  for await (const chunk of response as AsyncIterable<Buffer>) parts.push(chunk);
  const result = JSON.parse(Buffer.concat(parts).toString("utf8"));
  if (response.statusCode !== 200) throw new CaRpcError(result.code, result.message);
  return result as T;
}

export class CaAgentClient {
  readonly dataDirectory: string;
  private starting?: Promise<void>;

  constructor(directory?: string) {
    this.dataDirectory = caDataDirectory(directory);
  }

  private async request(path: string, body: object, signal?: AbortSignal, timeoutMs = 0) {
    const token = await readAccessToken(this.dataDirectory);
    const payload = JSON.stringify(body);
    return new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = request({
        socketPath: caSocketPath(this.dataDirectory),
        method: "POST", path, signal,
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      }, resolve);
      outgoing.once("error", reject);
      if (timeoutMs) outgoing.setTimeout(timeoutMs, () => outgoing.destroy(new Error("CA request timed out")));
      outgoing.end(payload);
    });
  }

  private async call<T>(path: string, body: object = {}) {
    return decode<T>(await this.request(path, body, undefined, 8000));
  }

  async health() {
    const health = await this.call<{ version: number; hostRuns?: boolean; magpieProvider?: boolean; model: { id: string; provider: string } | null }>("/health");
    if (health.version !== CA_PROTOCOL_VERSION) throw new CaRpcError("INCOMPATIBLE_PROTOCOL", "CA app-server version is incompatible");
    return health;
  }

  async connectOrStart() {
    if (!this.starting) {
      this.starting = this.connect().finally(() => { this.starting = undefined; });
    }
    return this.starting;
  }

  private async connect() {
    try {
      await this.health();
      return;
    } catch (error) {
      if (error instanceof CaRpcError) throw error;
    }
    const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
    let startupError: Error | undefined;
    const executable = process.env.AGENT_NATIVE_NODE_BIN || process.execPath;
    const child = spawn(executable, [cli, "serve", "--data-dir", this.dataDirectory], {
      detached: true, stdio: "ignore", windowsHide: true,
      env: process.versions.electron && executable === process.execPath ? { ...process.env, ELECTRON_RUN_AS_NODE: "1" } : process.env,
    });
    child.once("error", error => { startupError = error; });
    child.unref();
    for (let attempt = 0; attempt < 50; attempt++) {
      if (startupError) throw startupError;
      try {
        await this.health();
        return;
      } catch (error) {
        if (error instanceof CaRpcError) throw error;
        await sleep(100);
      }
    }
    throw new CaRpcError("RUNTIME_UNAVAILABLE", "CA App Server did not start. Run ca-agent serve to inspect the startup error.");
  }

  configure(settings: CaModelSettings) { return this.call<{ configured: boolean }>("/configure", settings); }
  importSessions(input: { source: string; kind: "sqlite" | "tui"; cwd: string }) {
    return this.call<{ imported: number; existing: number; active: number; platformOwned: number }>("/session/import", input);
  }
  toolCatalog() {
    return this.call<Array<{ name: string; description: string; parameters: Record<string, unknown> }>>("/tool/catalog");
  }
  listSessions() { return this.call<CaSessionSummary[]>("/session/list"); }
  createSession(input: { title?: string; cwd: string; projectId?: string }) { return this.call<CaSessionSummary>("/session/create", input); }
  getSessionSummary(id: string) { return this.call<CaSessionSummary>("/session/summary", { id }); }
  getSession(id: string, query?: CaHistoryQuery) { return this.call<CaSession>("/session/read", { id, query }); }
  renameSession(id: string, title: string) { return this.call<CaSessionSummary>("/session/rename", { id, title }); }
  deleteSession(id: string) { return this.call<{ deleted: boolean }>("/session/delete", { id }); }
  startRun(input: CaRunRequest) { return this.call<{ runId: string }>("/run/start", input); }
  async requestComposerPrediction(id: string, turnId: string): Promise<string | null> {
    const response = await this.request("/run/prediction", { id, turnId }, undefined, 30_000);
    return (await decode<{ text: string | null }>(response)).text;
  }
  abort(id: string) { return this.call<{ stopped: boolean }>("/run/abort", { id }); }
  answer(id: string, answer: string, selectedIndices?: number[]) {
    return this.call<{ answered: boolean }>("/run/answer", { id, answer, selectedIndices });
  }

  async *events(id: string, runId: string, after = 0, signal?: AbortSignal): AsyncIterable<CaRunEvent> {
    const response = await this.request("/run/events", { id, runId, after }, signal);
    if (response.statusCode !== 200) {
      await decode(response);
      return;
    }
    const lines = createInterface({ input: response, crlfDelay: Infinity, terminal: false });
    try {
      for await (const line of lines) if (line) yield JSON.parse(line) as CaRunEvent;
    } finally {
      lines.close();
      response.destroy();
    }
  }
}
