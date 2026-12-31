import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { normalizeToolPermissionMode } from "@agent/core";
import type { HostedCaRegistry } from "../customer-agent/hosted-ca-registry.js";
import { isHostedCaScope, type HostedCaResponse } from "../customer-agent/hosted-ca-protocol.js";
import { parseNativeGoalMutation } from "../execution/native-session-goal.js";
import type { RuntimeTodoContext } from "../execution/runtime-tool-injection";
import { parseSessionForkPoint } from "../session/session-fork-point.js";
import { RuntimeSessionError } from "../types.js";
import type { BrokerRunEvent, BrokerSubscription } from "./contracts.js";
import {
  type BrokerRequest,
  serializeBrokerError,
  requireSessionId,
  stringParam,
  requiredStringParam,
  numberParam,
  arrayOfStrings,
  arrayOfNumbers,
  messagePayloadParam,
  nativeAgentTypeParam,
  controllerParam,
  runOverridesParam,
  queryParam,
  toolResultRefParam,
  workspaceQueryParam,
  workspaceSessionQueryParam,
} from "./protocol.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";

const BROKER_SOCKET_NAME = "native-runtime.sock";

export function resolveNativeRuntimeSocketPath(
  directory: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") return join(directory, BROKER_SOCKET_NAME);
  const scope = createHash("sha256")
    .update(resolve(directory).toLowerCase())
    .digest("hex")
    .slice(0, 24);
  return `\\\\.\\pipe\\agentroam-native-runtime-${scope}`;
}

export function isFilesystemSocket(socketPath: string): boolean {
  return !socketPath.startsWith("\\\\.\\pipe\\");
}

export class BrokerSocketServer {
  private server: Server | null = null;
  private readonly subscribers = new Map<Socket, BrokerSubscription>();

  constructor(
    private readonly directory: string,
    private readonly application: RuntimeCoordinator,
    private readonly hostedCa: HostedCaRegistry,
    private readonly packageVersion?: string,
  ) {}

  get socketPath(): string {
    return resolveNativeRuntimeSocketPath(this.directory);
  }

  async start(onListening: () => void): Promise<void> {
    if (this.server) return;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    try { chmodSync(this.directory, 0o700); } catch { /* Best effort. */ }
    if (isFilesystemSocket(this.socketPath) && existsSync(this.socketPath)) {
      const error = new Error(`Native runtime broker socket is already in use: ${this.socketPath}`) as NodeJS.ErrnoException;
      error.code = "EADDRINUSE";
      throw error;
    }
    const server = createServer((socket) => this.handleSocket(socket));
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.removeListener("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.socketPath);
    });
    if (isFilesystemSocket(this.socketPath)) {
      try { chmodSync(this.socketPath, 0o600); } catch { /* Best effort. */ }
    }
    this.server = server;
    onListening();
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.subscribers.keys()) socket.destroy();
    this.subscribers.clear();
    this.hostedCa.close();
    // Node unlinks the Unix socket when it stops listening. By the time accepted
    // connections drain and close resolves, a replacement may own the same path.
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  publish(sessionId: string, event: BrokerRunEvent): void {
    for (const [socket, subscription] of this.subscribers) {
      if (subscription.sessionId !== sessionId) continue;
      // A browser may attach while the retained previous run is terminal and
      // then start a new turn. Sequence numbers are run-local, so reset the
      // cursor when the broker moves this subscription to that new run.
      if (subscription.runId !== event.runId) {
        subscription.runId = event.runId;
        subscription.afterSequence = 0;
      }
      if (event.sequence <= subscription.afterSequence) continue;
      subscription.afterSequence = event.sequence;
      this.write(socket, { type: "event", event });
    }
  }

  private handleSocket(socket: Socket): void {
    let buffer = "";
    let host: ReturnType<HostedCaRegistry["attach"]> | undefined;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          if (host) {
            try { host.receive(JSON.parse(line) as HostedCaResponse); }
            catch { socket.destroy(); return; }
          } else {
            this.handleSocketLine(socket, line, (connection) => { host = connection; });
          }
        }
        newline = buffer.indexOf("\n");
      }
    });
    socket.on("close", () => { this.subscribers.delete(socket); host?.close(); });
    socket.on("error", () => this.subscribers.delete(socket));
  }

  private handleSocketLine(
    socket: Socket, line: string, setHostedCa: (host: ReturnType<HostedCaRegistry["attach"]>) => void,
  ): void {
    let request: BrokerRequest;
    try {
      request = JSON.parse(line) as BrokerRequest;
    } catch {
      socket.end();
      return;
    }
    if (!request.id || !request.method || !request.params || typeof request.params !== "object") {
      this.write(socket, { id: request.id || "", ok: false, error: { message: "Invalid broker request" } });
      socket.end();
      return;
    }
    if (request.method === "registerHostedCa") {
      const { scope } = request.params;
      try {
        if (!isHostedCaScope(scope)) throw new RuntimeSessionError("Invalid CA host scope", "INVALID_SESSION_ID");
        setHostedCa(this.hostedCa.attach(scope, message => this.write(socket, message), () => socket.destroy()));
        this.write(socket, { id: request.id, ok: true, result: {} });
        this.application.resumeHostedCaQueues(scope);
      } catch (error) {
        this.write(socket, { id: request.id, ok: false, error: serializeBrokerError(error) });
        socket.end();
      }
      return;
    }
    if (request.method === "subscribe") {
      const sessionId = stringParam(request.params, "sessionId");
      const afterSequence = numberParam(request.params, "afterSequence") ?? 0;
      if (!sessionId) {
        this.write(socket, { id: request.id, ok: false, error: { message: "sessionId is required" } });
        socket.end();
        return;
      }
      const runId = request.params.afterRunId;
      let snapshot = this.application.snapshot(sessionId, afterSequence);
      if ((typeof runId === "string" || runId === null) && snapshot.runId !== runId && afterSequence !== 0) {
        snapshot = this.application.snapshot(sessionId, 0);
      }
      this.subscribers.set(socket, {
        sessionId,
        runId: snapshot.runId,
        afterSequence: snapshot.snapshotRevision,
      });
      this.write(socket, { id: request.id, ok: true, result: { runId: snapshot.runId, snapshotRevision: snapshot.snapshotRevision } });
      for (const event of snapshot.events) this.write(socket, { type: "event", event });
      return;
    }
    void this.handleRequest(request).then(
      (result) => {
        this.write(socket, { id: request.id, ok: true, result });
        socket.end();
      },
      (error) => {
        this.write(socket, { id: request.id, ok: false, error: serializeBrokerError(error) });
        socket.end();
      },
    );
  }

  private async handleRequest(request: BrokerRequest): Promise<unknown> {
    const sessionId = stringParam(request.params, "sessionId");
    switch (request.method) {
      case "ping": return { ok: true, pid: process.pid, packageVersion: this.packageVersion };
      case "health": return this.application.health();
      case "listWorkspaces": return this.application.listWorkspaces(
        nativeAgentTypeParam(request.params, "agentType"),
        workspaceQueryParam(request.params),
      );
      case "importWorkspace": return this.application.importWorkspace(
        nativeAgentTypeParam(request.params, "agentType"),
        requiredStringParam(request.params, "path"),
        stringParam(request.params, "name") || undefined,
      );
      case "listWorkspaceSessions": return this.application.listWorkspaceSessions(
        nativeAgentTypeParam(request.params, "agentType"),
        requiredStringParam(request.params, "workspaceId"),
        workspaceSessionQueryParam(request.params),
      );
      case "list": return this.application.list(stringParam(request.params, "projectId") || undefined);
      case "liveSessions": return this.application.liveSessions();
      case "refresh": return this.application.refresh(stringParam(request.params, "projectId") || undefined);
      case "create": return this.application.create({
        ...(request.params.todoContext ? { todoContext: request.params.todoContext as RuntimeTodoContext } : {}),
        ...(stringParam(request.params, "historyThreadKey") ? { historyThreadKey: stringParam(request.params, "historyThreadKey")! } : {}),
        ...(stringParam(request.params, "historyRecordId") ? { historyRecordId: stringParam(request.params, "historyRecordId")! } : {}),
        agentType: request.params.agentType === "customer-agent" ? "customer-agent" : nativeAgentTypeParam(request.params, "agentType"),
        title: stringParam(request.params, "title") || "New session",
        cwd: stringParam(request.params, "cwd") || "",
        ...(stringParam(request.params, "projectId") ? { projectId: stringParam(request.params, "projectId")! } : {}),
      });
      case "fork": return this.application.fork(requireSessionId(sessionId));
      case "forkAt": return this.application.fork(requireSessionId(sessionId), parseSessionForkPoint(request.params.point));
      case "delete": return this.application.delete(requireSessionId(sessionId));
      case "get": return this.application.get(requireSessionId(sessionId), queryParam(request.params));
      case "recallSessionHistory": return this.application.recallSessionHistory(requiredStringParam(request.params, "threadKey"), requiredStringParam(request.params, "recordId"), request.params.input, stringParam(request.params, "sessionId") ?? undefined);
      case "getSummary": return this.application.getSummary(requireSessionId(sessionId));
      case "getToolResult": return this.application.getSessionToolResult(
        requireSessionId(sessionId),
        toolResultRefParam(request.params),
      );
      case "getQueryIndex": return this.application.getQueryIndex(requireSessionId(sessionId));
      case "watchPath": return this.application.getSessionWatchPath(requireSessionId(sessionId));
      case "startRun": return this.application.startRun(
        requireSessionId(sessionId),
        stringParam(request.params, "input") || "",
        arrayOfStrings(request.params.images),
        controllerParam(request.params.controller),
        undefined,
        undefined,
        undefined,
        runOverridesParam(request.params),
      );
      case "listModels": return this.application.listModels(nativeAgentTypeParam(request.params, "agentType"));
      case "getCodexComposerCatalog": return this.application.getCodexComposerCatalog(
        stringParam(request.params, "cwd") ?? "", stringParam(request.params, "fileQuery") ?? undefined,
      );
      case "requestComposerPrediction": return this.application.requestComposerPrediction(
        requireSessionId(sessionId), requiredStringParam(request.params, "turnId"),
      );
      case "bindTodoContext": return this.application.bindTodoContext(requireSessionId(sessionId), request.params.context as RuntimeTodoContext);
      case "snapshot": return this.application.snapshot(requireSessionId(sessionId), numberParam(request.params, "afterSequence") ?? 0);
      case "messageSnapshot": return this.application.messageSnapshot(requireSessionId(sessionId),
        requiredStringParam(request.params, "sourceMessageId"), numberParam(request.params, "afterSequence") ?? 0,
        stringParam(request.params, "queueItemId") || undefined);
      case "getGoals": return this.application.getGoals(
        requireSessionId(sessionId),
        controllerParam(request.params.controller),
        request.params.resume !== false,
      );
      case "enqueueGoal": return this.application.enqueueGoal(
        requireSessionId(sessionId),
        stringParam(request.params, "objective") || "",
        stringParam(request.params, "sourceMessageId") || undefined,
        controllerParam(request.params.controller),
      );
      case "updateGoal": return this.application.updateGoal(
        requireSessionId(sessionId),
        requiredStringParam(request.params, "goalId"),
        requiredStringParam(request.params, "objective"),
      );
      case "enqueueMessage": return this.application.enqueueMessage(
        requireSessionId(sessionId),
        {
          sourceMessageId: requiredStringParam(request.params, "sourceMessageId"),
          content: requiredStringParam(request.params, "content"),
          messagePayload: messagePayloadParam(request.params.messagePayload),
        },
        controllerParam(request.params.controller),
      );
      case "reorderGoals": return this.application.reorderGoals(
        requireSessionId(sessionId),
        arrayOfStrings(request.params.orderedIds) ?? [],
      );
      case "reorderMessages": return this.application.reorderMessages(
        requireSessionId(sessionId),
        arrayOfStrings(request.params.orderedIds) ?? [],
      );
      case "updateMessage": return this.application.updateMessage(
        requireSessionId(sessionId),
        requiredStringParam(request.params, "messageId"),
        requiredStringParam(request.params, "content"),
        messagePayloadParam(request.params.messagePayload),
      );
      case "cancelMessage": return this.application.cancelMessage(
        requireSessionId(sessionId),
        requiredStringParam(request.params, "messageId"),
      );
      case "steerMessage": return this.application.steerMessage(
        requireSessionId(sessionId),
        requiredStringParam(request.params, "messageId"),
        request.params.kind === "goal" ? "goal" : undefined,
      );
      case "cancelGoal": return this.application.cancelGoal(
        requireSessionId(sessionId),
        stringParam(request.params, "goalId") || "",
        controllerParam(request.params.controller),
      );
      case "answer": return this.application.answerQuestion(
        stringParam(request.params, "questionId") || "",
        { answer: stringParam(request.params, "answer") || "", selectedIndices: arrayOfNumbers(request.params.selectedIndices) },
      );
      case "abort": return this.application.abort(sessionId || undefined, {
        expectedRunId: stringParam(request.params, "expectedRunId") || undefined,
        source: stringParam(request.params, "source") || undefined,
        trigger: request.params.trigger === "button" || request.params.trigger === "keyboard" ? request.params.trigger : "api",
      });
      case "release": return this.application.release(requireSessionId(sessionId));
      case "steer": return this.application.steer(requireSessionId(sessionId), stringParam(request.params, "input") || "");
      case "setPermissionMode": return this.application.setPermissionMode(
        requireSessionId(sessionId),
        normalizeToolPermissionMode(request.params.permissionMode),
      );
      case "setNativeMode": return this.application.setNativeMode(
        requireSessionId(sessionId),
        requiredStringParam(request.params, "preset"),
      );
      case "setNativePermissionPreset": return this.application.setNativePermissionPreset(
        requireSessionId(sessionId),
        requiredStringParam(request.params, "preset"),
      );
      case "getNativeGoal": return this.application.getNativeGoal(requireSessionId(sessionId));
      case "listBackgroundJobs": return this.application.listBackgroundJobs(requireSessionId(sessionId));
      case "getBackgroundJobOutput": return this.application.getBackgroundJobOutput(requireSessionId(sessionId), requiredStringParam(request.params, "jobId"));
      case "stopBackgroundJob": return this.application.stopBackgroundJob(requireSessionId(sessionId), requiredStringParam(request.params, "jobId"));
      case "mutateNativeGoal": return this.application.mutateNativeGoal(requireSessionId(sessionId), parseNativeGoalMutation(request.params.mutation));
      case "handoff": return this.application.handoff(requireSessionId(sessionId), controllerParam(request.params.controller));
      default: throw new RuntimeSessionError(`Unsupported broker method: ${request.method}`, "OPERATION_NOT_SUPPORTED");
    }
  }

  private write(socket: Socket, value: unknown): void {
    if (socket.destroyed || !socket.writable) return;
    socket.write(`${JSON.stringify(value)}\n`);
  }
}
