import { agentHost } from "../../agent-host";
import {
  getNativeRuntimeService,
  isNativeSessionId,
} from "../../../../lib/native-runtime/native-runtime-service";
import { connectHostedCaSession, isHostedCaSession } from "../../../../lib/native-runtime/hosted-ca-runtime";
import { ensurePushHook } from "../../../../lib/notifications/push-hook";
import { hasPersonalAgentDevice, needsPersonalAgentDevice, personalAgentAccessDenied } from "../../../../lib/personal-agent/personal-agent-access";
import type { RunStreamFrame } from "@agent/shared/contracts/agent-api";

export async function GET(request: Request) {
  ensurePushHook();
  const query = new URL(request.url).searchParams;
  const channels = query.getAll("channel");
  const shared = channels.length > 0;
  if (channels.length > 32 || (shared && query.has("sessionId"))) {
    return new Response("Invalid stream subscriptions", { status: 400 });
  }
  const subscriptions = shared ? channels.map(value => new URLSearchParams(value)) : [query];
  const paired = hasPersonalAgentDevice(request);
  for (const params of subscriptions) {
    const id = params.get("sessionId");
    if (!id) return new Response("sessionId is required", { status: 400 });
    if (!paired && needsPersonalAgentDevice(id)) return personalAgentAccessDenied();
  }

  // Last-Event-ID describes only a single stream. A shared reconnect supplies
  // a separate replay position for every channel in the request.
  const lastId = shared ? null : request.headers.get("last-event-id");
  const encoder = new TextEncoder();
  const stops = new Set<() => void>();
  const cancel = () => {
    request.signal.removeEventListener("abort", cancel);
    for (const stop of stops) stop();
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let remaining = subscriptions.length;
      const write = (text: string) => controller.enqueue(encoder.encode(text));
      const send = (frame: RunStreamFrame) => write(`data: ${JSON.stringify(frame)}\n\n`);
      write(": connected\n\n");
      request.signal.addEventListener("abort", cancel, { once: true });

      subscriptions.forEach((params, index) => {
        let closed = false;
        let unsubscribe: (() => void) | undefined;
        const finish = () => {
          if (closed) return;
          closed = true;
          stops.delete(finish);
          unsubscribe?.();
          if (--remaining === 0) {
            request.signal.removeEventListener("abort", cancel);
            try { controller.close(); } catch { /* reader cancelled */ }
          }
        };
        stops.add(finish);
        if (request.signal.aborted) return finish();

        const disconnected = () => {
          if (!closed && shared) send({ index, type: "closed" });
          finish();
        };
        const deliver = (id: string, event: { type: string }) => {
          if (closed) return;
          if (shared) send({ index, type: "event", id, event });
          else write(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`);
          if (["done", "error", "turn_aborted"].includes(event.type)) finish();
        };
        const ready = (id: string) => {
          if (shared && !closed) send({ index, type: "ready", id });
        };
        // Replay can synchronously finish a channel before subscribe returns.
        const attach = (stop: () => void) => {
          if (closed) stop();
          else unsubscribe = stop;
        };
        void subscribeToRun(params, lastId, {
          shared, ready, deliver, attach, disconnected, isClosed: () => closed,
        }).catch(error => {
          if (closed) return;
          if (!shared) {
            const message = error instanceof Error ? error.message : "Native stream failed";
            write(`event: error\ndata: ${JSON.stringify({ type: "error", message })}\n\n`);
          }
          disconnected();
        });
      });
    },
    cancel,
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

interface RunChannel {
  shared: boolean;
  ready(id: string): void;
  deliver(id: string, event: { type: string }): void;
  attach(stop: () => void): void;
  disconnected(): void;
  isClosed(): boolean;
}

async function subscribeToRun(params: URLSearchParams, lastId: string | null, channel: RunChannel) {
  const { shared, ready, deliver, attach, disconnected, isClosed } = channel;
  const id = params.get("sessionId")!;
  const native = isNativeSessionId(id);
  const hosted = !native && params.get("brokerCursor") === "1" && isHostedCaSession(id);
  if (!native && !hosted) {
    const header = Number.parseInt(lastId ?? "", 10);
    const from = Number.parseInt(params.get("afterEventId") ?? "", 10);
    const cursor = Number.isSafeInteger(header) ? header
      : Number.isSafeInteger(from) ? from
      : agentHost.isSessionRunning(id) ? 0 : agentHost.getLatestEventId(id);
    ready(String(cursor));
    attach(agentHost.subscribe(id, (event, sequence) => deliver(String(sequence), event), cursor));
    return;
  }

  const sessionId = hosted ? await connectHostedCaSession(id) : id;
  if (isClosed()) return;
  const service = getNativeRuntimeService();
  // Only the run ID and cursor are needed here. subscribe() replays any
  // missing events, so avoid transferring the full run on every reconnect.
  const snapshot = await service.snapshot(sessionId, Number.MAX_SAFE_INTEGER);
  if (isClosed()) return;
  const from = Number.parseInt(params.get(hosted ? "afterEventId" : "afterSequence") ?? "", 10);
  const cursor = parseNativeEventCursor(lastId) ?? (Number.isSafeInteger(from)
    ? { runId: params.get("afterRunId"), sequence: from } : null);
  const sequence = cursor
    ? (!cursor.runId || cursor.runId === snapshot.runId ? cursor.sequence : 0)
    : hosted && snapshot.controller !== null ? 0 : snapshot.snapshotRevision;
  ready(snapshot.runId ? `${snapshot.runId}:${sequence}` : String(sequence));
  attach(await service.subscribe(sessionId, sequence, entry => {
    const { runId, sequence, event } = entry;
    const payload = hosted ? event : { ...event, _nativeRunId: runId, _nativeSequence: sequence };
    deliver(`${runId}:${sequence}`, payload);
  }, hosted ? { afterRunId: cursor?.runId ?? snapshot.runId, onDisconnect: disconnected }
    : shared ? { onDisconnect: disconnected } : undefined));
}

function parseNativeEventCursor(value: string | null): { runId: string | null; sequence: number } | null {
  if (!value) return null;
  const separator = value.lastIndexOf(":");
  if (separator < 0) {
    const sequence = Number.parseInt(value, 10);
    return Number.isSafeInteger(sequence) ? { runId: null, sequence } : null;
  }
  const runId = value.slice(0, separator);
  const sequence = Number.parseInt(value.slice(separator + 1), 10);
  return runId && Number.isSafeInteger(sequence) ? { runId, sequence } : null;
}
