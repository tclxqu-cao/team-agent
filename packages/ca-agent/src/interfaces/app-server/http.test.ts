import type { IncomingMessage, RequestListener, RequestOptions, Server, ServerOptions } from "node:http";
import { request } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentEvent, IAgentLoop } from "@agent/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { CaRunPlan } from "../host/run-plan.js";
import { CaAgentClient } from "../sdk/index.js";
import { CA_PROTOCOL_VERSION } from "../protocol/contract.js";
import { readAccessToken } from "../protocol/local-auth.js";
import { CaSettings } from "../../infrastructure/persistence/settings.js";
import type { CaAgentService } from "../../application/run/service.js";
import { serveCaAgent } from "./http.js";

const transport = vi.hoisted(() => ({ deadlineMs: 120, server: undefined as Server | undefined }));

// Run Node's actual HTTP parser and deadline checker on an in-memory connection.
vi.mock("node:http", async importOriginal => {
  const http = await importOriginal<typeof import("node:http")>();
  return {
    ...http,
    createServer(options: ServerOptions | RequestListener, listener?: RequestListener) {
      const server = http.createServer({
        requestTimeout: transport.deadlineMs,
        connectionsCheckingInterval: 10,
        ...(typeof options === "function" ? {} : options),
      }, typeof options === "function" ? options : listener);
      server.listen = () => {
        server.emit("listening");
        return server;
      };
      transport.server = server;
      return server;
    },
    request(options: RequestOptions, onResponse?: (response: IncomingMessage) => void) {
      return http.request({
        ...options,
        createConnection: () => {
          const [client, peer] = duplexPair();
          for (const [socket, other] of [[client, peer], [peer, client]]) {
            Object.assign(socket, {
              setTimeout: () => socket,
              setNoDelay: () => socket,
              ref: () => socket,
              unref: () => socket,
              destroySoon: () => socket.end(() => socket.destroy()),
            });
            socket.once("close", () => other.destroy());
          }
          transport.server!.emit("connection", peer);
          return client;
        },
      }, onResponse);
    },
  };
});

vi.mock("node:fs/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  chmod: async () => undefined,
}));

vi.mock("node:timers/promises", async importOriginal => {
  const timers = await importOriginal<typeof import("node:timers/promises")>();
  return {
    ...timers,
    setTimeout: <T>(ms: number, value: T, options: { signal?: AbortSignal; ref?: boolean }) =>
      timers.setTimeout(ms === 300_000 ? transport.deadlineMs : ms, value, options),
  };
});

async function collect(events: AsyncIterable<AgentEvent>) {
  const result: AgentEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

const modelReply = (delta: Record<string, unknown>, finishReason = "stop") => new Response(
  "data: " + JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] }) + "\n\ndata: [DONE]\n\n",
  { headers: { "Content-Type": "text/event-stream" } },
);
const modelTool = (value: number) => modelReply({
  tool_calls: [{
    index: 0, id: "lookup-" + value, type: "function",
    function: { name: "fixture_lookup", arguments: JSON.stringify({ value }) },
  }],
}, "tool_calls");

describe("CA App Server host request lifetime", () => {
  let directory: string;
  let server: Server;
  const fetchModel = vi.fn<typeof fetch>();

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "ca-host-http-"));
    vi.stubEnv("CA_AGENT_DATA_DIR", directory);
    vi.stubGlobal("fetch", fetchModel);
    const service = { modelInfo: async () => null } as CaAgentService;
    server = await serveCaAgent(directory, service, new CaSettings(directory), vi.fn());
  });

  afterEach(async () => {
    server.closeAllConnections();
    server.close();
    fetchModel.mockReset();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  function plan() {
    return new CaRunPlan().withWorkingDirectory(directory).withSemanticSkillMatching(false)
      .withModel("openai", { modelId: "transport-fixture", baseUrl: "https://fixture.invalid" });
  }

  function withLookup(runPlan: CaRunPlan, execute: (value: number) => Promise<string>) {
    return runPlan.withTool({
      name: "fixture_lookup", description: "Read a fixture value",
      parameters: { type: "object", properties: { value: { type: "number" } } },
      schema: z.object({ value: z.number() }),
      async execute(args) {
        return { toolCallId: "", content: await execute(Number(args.value)) };
      },
    });
  }

  it("uses the OpenAI-compatible transport when the running app server predates Magpie", async () => {
    const health = vi.spyOn(CaAgentClient.prototype, "health").mockResolvedValue({
      version: CA_PROTOCOL_VERSION, hostRuns: true, model: null,
    });
    try {
      fetchModel.mockResolvedValueOnce(Response.json({ data: [] }))
        .mockResolvedValueOnce(modelReply({ content: "Magpie response" }));
      const run = await plan().withModel("magpie", {
        modelId: "team/custom", baseUrl: "http://127.0.0.1:9999/v1", apiKey: "fixture-key",
      }).build();
      expect((await collect(run.run("fixture prompt", "test-magpie"))).at(-1))
        .toMatchObject({ type: "done", finalText: "Magpie response" });
      expect(fetchModel.mock.calls.map(([url]) => String(url))).toEqual([
        "http://127.0.0.1:9999/v1/models", "http://127.0.0.1:9999/v1/chat/completions",
      ]);
      expect(JSON.parse(String(fetchModel.mock.calls.at(-1)?.[1]?.body)).model).toBe("team/custom");
    } finally {
      health.mockRestore();
    }
  });

  it("delivers a delayed gateway reply past the old HTTP deadline", async () => {
    fetchModel.mockResolvedValueOnce(modelTool(1)).mockResolvedValueOnce(modelReply({ content: "answer received" }));
    const lookup = vi.fn(async () => {
      await delay(transport.deadlineMs * 2);
      return "answer";
    });
    const run = await withLookup(plan(), lookup).build();
    const events = await collect(run.run("delayed fixture reply", "test-delayed"));
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "answer received" });
    expect(lookup.mock.calls).toEqual([[1]]);
    expect(JSON.parse(String(fetchModel.mock.calls[1][1]?.body)).messages).toContainEqual(
      expect.objectContaining({ role: "tool", content: "answer" }),
    );
  });

  it("completes distinct tool steps whose combined duration crosses the old HTTP deadline", async () => {
    fetchModel.mockResolvedValueOnce(modelTool(1)).mockResolvedValueOnce(modelTool(2))
      .mockResolvedValueOnce(modelReply({ content: "both results received" }));
    const lookup = vi.fn(async (value: number) => {
      await delay(transport.deadlineMs * 0.75);
      return "value " + value;
    });
    const run = await withLookup(plan(), lookup).build();
    const turnId = "gateway-run";
    const events = await collect(run.run("multi-step fixture", "test-active", undefined, { turnId }));
    expect(events.filter(event => event.type === "turn_start" || event.type === "turn_end")).toEqual([
      { type: "turn_start", turnId, sessionId: "test-active" },
      { type: "turn_end", turnId, sessionId: "test-active" },
    ]);
    expect(events.every(event => event.turnId === turnId)).toBe(true);
    expect(events.slice(-2).map(event => event.type)).toEqual(["turn_end", "done"]);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "both results received", step: 3 });
    expect(lookup.mock.calls).toEqual([[1], [2]]);
    expect(events.filter(event => event.type === "tool_result").map(event => [event.step, event.result.content]))
      .toEqual([[1, "value 1"], [2, "value 2"]]);
  });

  it("still completes a short tool-free run", async () => {
    fetchModel.mockResolvedValueOnce(modelReply({ content: "fixture ok" }));
    const run = await plan().build();
    const events = await collect(run.run("quick fixture", "test-short"));
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "fixture ok" });
    expect(fetchModel).toHaveBeenCalledTimes(1);
  });

  it("returns a small tool preview and allows the model to page the captured output", async () => {
    const large = "head\n" + "mid ".repeat(12_000) + "\nlast line";
    let outputId: string | undefined;
    fetchModel.mockResolvedValueOnce(modelTool(1)).mockImplementationOnce(async (_url, init) => {
      const messages = JSON.parse(String(init?.body)).messages as Array<{ role: string; content: string }>;
      const preview = messages.find(message => message.role === "tool")?.content ?? "";
      expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(32 * 1024);
      outputId = /output_id="([^"]+)"/.exec(preview)?.[1];
      expect(outputId).toBeTruthy();
      return modelReply({ tool_calls: [{
        index: 0, id: "read-output", type: "function",
        function: { name: "read_tool_output", arguments: JSON.stringify({ output_id: outputId, offset: 45_000 }) },
      }] }, "tool_calls");
    }).mockResolvedValueOnce(modelReply({ content: "read the end" }));
    const run = await withLookup(plan(), async () => large).build();
    const events = await collect(run.run("large tool fixture", "test-large-output"));
    const results = events.filter(event => event.type === "tool_result");
    expect(results[0]?.result.metadata).toMatchObject({ outputId, originalBytes: Buffer.byteLength(large), truncated: true });
    expect(results[1]?.result.content).toContain("last line");
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "read the end", step: 3 });
  });

  it("can cancel a hosted turn before sending its request", async () => {
    const run = await plan().build();
    const events: AgentEvent[] = [];
    for await (const event of run.run("cancel before request", "test-before-request")) {
      events.push(event);
      if (event.type === "turn_start") run.abort();
    }
    expect(events.map(event => event.type)).toEqual(["turn_start", "turn_end", "turn_aborted"]);
    expect(events.every(event => event.turnId === events[0]?.turnId)).toBe(true);
    expect(fetchModel).not.toHaveBeenCalled();
  });

  it("can cancel a gateway approval after the old HTTP deadline", async () => {
    fetchModel.mockResolvedValueOnce(modelTool(1));
    const lookup = vi.fn();
    let run: IAgentLoop;
    const pending = plan().withToolPermissionGate({
      authorize: async () => {
        await delay(transport.deadlineMs * 2);
        run.abort();
        return "cancel";
      },
    });
    run = await withLookup(pending, lookup).build();
    const events = await collect(run.run("cancel fixture", "test-cancel"));
    expect(events.at(-1)).toMatchObject({ type: "turn_aborted" });
    expect(lookup).not.toHaveBeenCalled();
    expect(fetchModel).toHaveBeenCalledTimes(1);
  });

  it("still reports a real transport disconnect", async () => {
    fetchModel.mockResolvedValueOnce(modelTool(1));
    const run = await withLookup(plan(), async () => "value").build();
    await expect((async () => {
      for await (const event of run.run("disconnect fixture", "test-disconnect")) {
        if (event.type === "tool_call") server.closeAllConnections();
      }
    })()).rejects.toMatchObject({ code: "RUNTIME_INTERRUPTED" });
  });

  async function sendPartialBody(path: string, token: string) {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = request({ path, method: "POST", headers: { Authorization: "Bearer " + token } }, resolve);
      outgoing.once("error", reject);
      outgoing.write("{");
    });
    let body = "";
    for await (const chunk of response) body += chunk;
    return { response, body: JSON.parse(body) };
  }

  it.each(["/configure", "/run/host"])("times out an incomplete initial payload for %s", async path => {
    const { response, body } = await sendPartialBody(path, await readAccessToken(directory));
    expect(response.statusCode).toBe(408);
    expect(response.headers.connection).toBe("close");
    expect(body).toMatchObject({ code: "REQUEST_TIMEOUT" });
  });

  it("rejects and closes an unauthorized request with an open body", async () => {
    const { response, body } = await sendPartialBody("/run/host", "invalid-token");
    expect(response.statusCode).toBe(403);
    expect(response.headers.connection).toBe("close");
    expect(body).toMatchObject({ code: "FORBIDDEN" });
  });
});
