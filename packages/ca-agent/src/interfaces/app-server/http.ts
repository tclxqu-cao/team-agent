import { StaleSessionAnchorError } from "@agent/core";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmod, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { CaAgentService } from "../../application/run/service.js";
import type { CaSettings } from "../../infrastructure/persistence/settings.js";
import { CaAgentFault } from "../../domain/run/fault.js";
import { CA_PROTOCOL_VERSION, type CaHistoryQuery, type CaRunRequest } from "../protocol/contract.js";
import { hostFrames, type HostRequest } from "../protocol/host-run.js";
import { caSocketPath } from "../protocol/local-address.js";
import { authorizeLocalRequest, createAccessToken } from "../protocol/local-auth.js";

import { serveHostRun } from "./host-run.js";
import { caToolCatalog } from "./tool-catalog.js";

type ImportSessions = (source: string, kind: "sqlite" | "tui", cwd: string) => Promise<unknown>;

const MAX_REQUEST_BYTES = 24 * 1024 * 1024;
const REQUEST_BODY_TIMEOUT_MS = 300_000;

class RequestBodyTimeout extends Error {}

async function readWithinDeadline<T>(body: Promise<T>): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      body,
      delay(REQUEST_BODY_TIMEOUT_MS, undefined, { signal: timer.signal, ref: false }).then(() => {
        throw new RequestBodyTimeout("CA request body timed out");
      }),
    ]);
  } finally {
    timer.abort();
  }
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) {
    length += chunk.length;
    if (length > MAX_REQUEST_BYTES) throw new CaAgentFault("INVALID_REQUEST", "CA request exceeds the size limit");
    chunks.push(chunk);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CaAgentFault("INVALID_REQUEST", "Expected a JSON object");
  return value as Record<string, unknown>;
}

function string(value: unknown, name: string) {
  if (typeof value !== "string" || !value.trim()) throw new CaAgentFault("INVALID_REQUEST", name + " is required");
  return value;
}

function send(response: ServerResponse, code: number, data: unknown) {
  response.writeHead(code, { "Content-Type": "application/json" });
  response.end(JSON.stringify(data));
}

async function route(importSessions: ImportSessions, service: CaAgentService, settings: CaSettings, method: string, body: Record<string, unknown>) {
  switch (method) {
    case "/health": return { version: CA_PROTOCOL_VERSION, hostRuns: true, magpieProvider: true, model: await service.modelInfo() };
    case "/tool/catalog": return caToolCatalog();
    case "/configure": {
      await settings.saveModel({
        provider: string(body.provider, "provider"),
        modelId: string(body.modelId, "modelId"),
        baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
        apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
      });
      return { configured: true };
    }
    case "/session/import": return importSessions(string(body.source, "legacy source"), body.kind === "tui" ? "tui" : "sqlite", string(body.cwd, "cwd"));
    case "/session/list": return service.list();
    case "/session/create": {
      const cwd = resolve(string(body.cwd, "cwd"));
      if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw new CaAgentFault("INVALID_REQUEST", "Working directory does not exist");
      return service.create(typeof body.title === "string" ? body.title : "New CA session", cwd, typeof body.projectId === "string" ? body.projectId : undefined);
    }
    case "/session/summary": return service.readSummary(string(body.id, "session id"));
    case "/session/read": return service.read(string(body.id, "session id"), body.query as CaHistoryQuery | undefined);
    case "/session/rename": return service.rename(string(body.id, "session id"), string(body.title, "title"));
    case "/session/delete": await service.delete(string(body.id, "session id")); return { deleted: true };
    case "/run/prediction": return { text: await service.predictions.request(string(body.id, "session id"), string(body.turnId, "turn id")) };
    case "/run/start": {
      const images = body.images;
      if (images !== undefined && (!Array.isArray(images) || images.some(value => typeof value !== "string"))) {
        throw new CaAgentFault("INVALID_REQUEST", "images must be an array of data URLs");
      }
      const attachments = body.attachments;
      if (attachments !== undefined && (!Array.isArray(attachments) || attachments.length > 8 || attachments.some(value => (
        !value || typeof value !== "object" || typeof (value as { name?: unknown }).name !== "string"
        || typeof (value as { mimeType?: unknown }).mimeType !== "string"
        || typeof (value as { data?: unknown }).data !== "string"
        || (typeof (value as { localPath?: unknown }).localPath !== "undefined" && typeof (value as { localPath?: unknown }).localPath !== "string")
      )))) {
        throw new CaAgentFault("INVALID_REQUEST", "attachments must be an array of { name, mimeType, data }");
      }
      const totalBytes = Array.isArray(attachments) ? attachments.reduce((sum, value) => (
        sum + Buffer.byteLength((value as { data: string }).data, "base64")
      ), 0) : 0;
      if (totalBytes > 8 * 1024 * 1024) throw new CaAgentFault("INVALID_REQUEST", "attachments exceed 8 MB");
      return service.start({ ...body, id: string(body.id, "session id"), input: string(body.input, "input") } as CaRunRequest);
    }
    case "/run/abort": service.abort(string(body.id, "session id")); return { stopped: true };
    case "/run/answer": return { answered: service.answer(string(body.id, "question id"), {
      answer: typeof body.answer === "string" ? body.answer : "",
      selectedIndices: Array.isArray(body.selectedIndices) ? body.selectedIndices.filter((item): item is number => Number.isInteger(item)) : undefined,
    }) };
    default: throw new CaAgentFault("INVALID_REQUEST", "Unknown CA operation");
  }
}

export async function serveCaAgent(directory: string, service: CaAgentService, settings: CaSettings, importSessions: ImportSessions) {
  const socket = caSocketPath(directory);
  const token = await createAccessToken(directory);
  // Host RPC keeps the POST open for tool replies until the run ends. Bound
  // headers and initial reads separately so that deadline cannot close a live run.
  const server = createServer({ headersTimeout: 60_000, requestTimeout: 0 }, async (request, response) => {
    if (request.method !== "POST" || !authorizeLocalRequest(request.headers.authorization, token)) {
      response.setHeader("Connection", "close");
      send(response, 403, { code: "FORBIDDEN", message: "CA local authorization failed" });
      return;
    }
    try {
      if (request.url === "/run/host") {
        const messages = hostFrames<HostRequest>(request);
        const { value: start } = await readWithinDeadline(messages.next());
        await serveHostRun(start, messages, response, settings, directory, service.predictions);
        return;
      }
      const body = await readWithinDeadline(readBody(request));
      if (request.url === "/run/events") {
        const lifecycle = new AbortController();
        response.on("close", () => lifecycle.abort());
        const after = typeof body.after === "number" && Number.isSafeInteger(body.after) && body.after >= 0 ? body.after : 0;
        const events = service.events(string(body.id, "session id"), string(body.runId, "run id"), after, lifecycle.signal);
        for await (const event of events) {
          if (!response.headersSent) response.writeHead(200, { "Content-Type": "application/x-ndjson" });
          if (!response.write(JSON.stringify(event) + "\n")) await once(response, "drain", { signal: lifecycle.signal });
        }
        response.end();
      } else {
        send(response, 200, await route(importSessions, service, settings, request.url ?? "", body));
      }
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (!request.complete) response.setHeader("Connection", "close");
      if (error instanceof RequestBodyTimeout) {
        send(response, 408, { code: "REQUEST_TIMEOUT", message: error.message });
        return;
      }
      const code = error instanceof CaAgentFault ? error.code : error instanceof StaleSessionAnchorError ? "STALE_SESSION_ANCHOR"
        : error instanceof SyntaxError ? "INVALID_REQUEST" : "INTERNAL_ERROR";
      const status = code === "SESSION_NOT_FOUND" || code === "RUN_NOT_FOUND" ? 404 : (code === "SESSION_ALREADY_RUNNING" || code === "STALE_SESSION_ANCHOR") ? 409 : code === "INTERNAL_ERROR" ? 500 : 400;
      send(response, status, { code, message: error instanceof Error ? error.message : String(error) });
    }
  });
  const listening = once(server, "listening");
  server.listen(socket);
  await listening;
  if (process.platform !== "win32") await chmod(socket, 0o600);
  return server;
}
