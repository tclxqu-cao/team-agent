import type { IncomingMessage, RequestListener, RequestOptions, Server, ServerOptions } from "node:http";
import { request } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { ComposerPredictions, type AgentEvent, type IAgentLoop } from "@agent/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { CaRunPlan } from "../host/run-plan.js";
import { CaAgentClient } from "../sdk/index.js";
import { CA_PROTOCOL_VERSION } from "../protocol/contract.js";
import { readAccessToken } from "../protocol/local-auth.js";
import { CaSettings } from "../../infrastructure/persistence/settings.js";
import { AskUserTool } from "../../infrastructure/tools/builtin/agents/AskUserTool.js";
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
const bashCall = (id: string, args: Record<string, unknown>) => modelReply({
  tool_calls: [{
    index: 0, id, type: "function",
    function: { name: "bash", arguments: JSON.stringify(args) },
  }],
}, "tool_calls");

function startedJobId(options?: RequestInit): string {
  const request = JSON.parse(String(options?.body));
  const message = request.messages.find((item: { role: string; tool_call_id?: string }) =>
    item.role === "tool" && item.tool_call_id === "start");
  const id = /^Bash job ([\da-f-]+): running$/.exec(String(message?.content))?.[1];
  expect(id).toBeDefined();
  return id!;
}

describe("CA App Server host request lifetime", () => {
  let directory: string;
  let server: Server;
  const fetchModel = vi.fn<typeof fetch>();

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "ca-host-http-"));
    vi.stubEnv("CA_AGENT_DATA_DIR", directory);
    vi.stubGlobal("fetch", fetchModel);
    const service = { modelInfo: async () => null, predictions: new ComposerPredictions() } as CaAgentService;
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

  it("shares a lazy, tool-free suggestion for exactly the completed host turn", async () => {
    const client = new CaAgentClient(directory);
    const saved = vi.fn();
    fetchModel.mockResolvedValueOnce(modelReply({ content: "有三处差异。" }))
      .mockResolvedValueOnce(modelReply({ content: "具体是哪三处？" }))
      .mockResolvedValueOnce(modelReply({ content: "列好了。" }));
    const run = await plan().withSystemPrompt("private-system").withSessionStore({
      get: async () => null, addMessage: saved,
    }).build();
    const events = await collect(run.run("对比一下", "chat", undefined, { turnId: "first" }));
    expect(events.at(-1)).toMatchObject({ type: "done", composerTurnId: "first" });
    const written = saved.mock.calls.length;
    await expect(client.requestComposerPrediction("other", "first")).resolves.toBeNull();
    await expect(client.requestComposerPrediction("chat", "old")).resolves.toBeNull();
    expect(fetchModel).toHaveBeenCalledOnce();
    const request = () => client.requestComposerPrediction("chat", "first");
    expect(await Promise.all([request(), request()])).toEqual(["具体是哪三处？", "具体是哪三处？"]);
    expect(fetchModel).toHaveBeenCalledTimes(2);
    const sample = JSON.parse(String(fetchModel.mock.calls[1][1]?.body));
    expect(sample).toMatchObject({ model: "transport-fixture", max_tokens: 128 });
    expect(sample.tools).toBeUndefined();
    expect(JSON.stringify(sample)).not.toContain("private-system");
    expect(JSON.parse(sample.messages[1].content)).toEqual({ user: "对比一下", assistant: "有三处差异。" });
    expect(saved.mock.calls).toHaveLength(written);
    const next = await plan().build();
    await collect(next.run("列一下", "chat", undefined, { turnId: "second" }));
    await expect(request()).resolves.toBeNull();
    expect(fetchModel).toHaveBeenCalledTimes(3);
  });

  it.each([
    { status: "completed", exitCode: 0 },
    { status: "failed", exitCode: 1 },
  ])("waits for a live job after repeated status checks and delivers its $status result", async ({ status, exitCode }) => {
    const finish = join(directory, "poll-finished.signal");
    const script = join(directory, "poll-job.cjs");
    await writeFile(script, [
      'const fs = require("node:fs");',
      `const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(finish)})) {`,
      "  clearInterval(timer);",
      `  console.${exitCode === 0 ? "log" : "error"}("job fixture result");`,
      `  process.exitCode = ${exitCode};`,
      "} }, 25);",
    ].join("\n"));
    let polls = 0;
    let waits = 0;
    fetchModel
      .mockResolvedValueOnce(bashCall("start", { command: `"${process.execPath}" "${script}"`, background: true }))
      .mockImplementation(async (_url, options) => {
        const request = JSON.parse(String(options?.body));
        const jobId = startedJobId(options);
        if (request.messages.some((message: { role: string; content: unknown }) =>
          message.role === "user" && String(message.content).includes(`Bash job ${jobId}: ${status}`))) {
          expect(JSON.stringify(request.messages)).toContain("job fixture result");
          return modelReply({ content: "Background result received" });
        }
        if (!request.tools?.length || polls >= 6) return modelReply({ content: "Stopped while job was running" });
        return bashCall(`poll-${++polls}`, { action: "status", job_id: jobId });
      });
    const observer = vi.fn();
    const run = await plan().withDiagnosticObserver(observer).build();
    const events: AgentEvent[] = [];
    for await (const event of run.run("Wait for the command result", "repeated-status")) {
      events.push(event);
      if (event.type === "runtime_progress" && event.progressId === "ca-bash-wait") {
        waits++;
        await writeFile(finish, "");
      }
    }
    expect(waits).toBe(1);
    expect(polls).toBe(3);
    expect(events.filter(event => event.type === "tool_result" && event.result.metadata?.status === "running")).toHaveLength(4);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "Background result received" });
    expect(observer.mock.calls.some(([, observation]) => observation.type === "repeated_tool_cycle")).toBe(false);
  });

  it("allows two live status checks and an explicit cancel without waiting", async () => {
    const ready = join(directory, "cancel-ready.signal");
    const script = join(directory, "cancel-job.cjs");
    await writeFile(script, `require("node:fs").writeFileSync(${JSON.stringify(ready)}, "ready"); setTimeout(() => {}, 15000);`);
    const command = `"${process.execPath}" "${script}"`;
    fetchModel
      .mockResolvedValueOnce(bashCall("start", { command, background: true }))
      .mockImplementationOnce(async (_url, options) => {
        await vi.waitFor(() => readFile(ready, "utf8"));
        return bashCall("poll-1", { action: "status", job_id: startedJobId(options) });
      })
      .mockImplementationOnce(async (_url, options) => bashCall("poll-2", { action: "status", job_id: startedJobId(options) }))
      .mockImplementationOnce(async (_url, options) => bashCall("cancel", { action: "cancel", job_id: startedJobId(options) }))
      .mockResolvedValueOnce(modelReply({ content: "Cancelled on request" }));
    const run = await plan().build();
    const events: AgentEvent[] = [];
    for await (const event of run.run("Check the running command twice, then cancel", "status-then-cancel")) {
      events.push(event);
    }
    expect(events.some(event => event.type === "runtime_progress" && event.progressId === "ca-bash-wait")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({
      type: "tool_result", result: expect.objectContaining({ metadata: expect.objectContaining({ status: "cancelled" }) }),
    }));
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "Cancelled on request" });
  });

  it("completes more than thirty progressing tool requests through the default host run", async () => {
    const lookup = vi.fn(async (value: number) => `result ${value}`);
    for (let i = 1; i <= 35; i++) fetchModel.mockResolvedValueOnce(modelTool(i));
    fetchModel.mockResolvedValueOnce(modelReply({ content: "All lookups completed" }));

    const run = await withLookup(plan(), lookup).build();
    const events = await collect(run.run("Complete all lookups", "long-host-run"));

    expect(lookup.mock.calls.flat()).toEqual(Array.from({ length: 35 }, (_, index) => index + 1));
    expect(fetchModel).toHaveBeenCalledTimes(36);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "All lookups completed" });
  });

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

  it("lets a hosted CA run read an original question after compaction without republishing the reply", async () => {
    const saved = vi.fn();
    fetchModel.mockResolvedValueOnce(modelReply({ tool_calls: [{
      index: 0, id: "recall", type: "function",
      function: { name: "session_history", arguments: '{"question":1}' },
    }] }, "tool_calls")).mockResolvedValueOnce(modelReply({ content: "已核对" }));
    const run = await plan().withSessionStore({
      get: async () => ({ messages: [
        { role: "user", content: "两个长期 Bot" },
        { role: "assistant", content: "PRIVATE_EARLY_REPLY" },
        { role: "user", content: "按分类整理" },
        { role: "assistant", content: "等待下一步" },
        { role: "user", name: "__compaction_checkpoint__",
          content: JSON.stringify({ summary: "已整理信息", recentMessages: [] }) },
      ] }),
      addMessage: saved,
    }).build();
    const events = await collect(run.run("之前说了什么", "host-recall"));
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "已核对" });
    const request = (i: number) => String(fetchModel.mock.calls[i][1]?.body);
    expect(request(0)).toContain("session_history");
    expect(request(0)).toContain("[Q1] User");
    expect(request(0)).not.toContain("PRIVATE_EARLY_REPLY");
    expect(request(1)).toContain("PRIVATE_EARLY_REPLY");
    expect(JSON.stringify({ events, saved: saved.mock.calls })).not.toContain("PRIVATE_EARLY_REPLY");
  });

  it("returns the host tool correction and keeps private observations out of history and events", async () => {
    const execute = vi.fn(async () => ({
      toolCallId: "", content: "frame metadata", modelContent: "OCR_PRIVATE",
      modelAttachments: [{ type: "image" as const, mimeType: "image/jpeg", dataUrl: "data:image/jpeg;base64,YWJj" }],
    }));
    const saved: unknown[] = [];
    fetchModel.mockResolvedValueOnce(modelTool(0)).mockResolvedValueOnce(modelTool(1))
      .mockResolvedValueOnce(modelTool(0)).mockResolvedValueOnce(modelReply({ content: "done" }));
    const run = await plan().withSessionStore({
      get: async () => null, addMessage: async (_, message) => { saved.push(message); },
    }).withTool({
      name: "fixture_lookup", description: "Test a host observation", parameters: { type: "object" },
      schema: z.object({ value: z.number().positive() }), argumentHint: () => "Use a positive value", execute,
    }).build();
    const events = await collect(run.run("observe", "host-observation"));
    const request = (index: number) => String(fetchModel.mock.calls[index][1]?.body);
    expect(execute).toHaveBeenCalledOnce();
    expect(request(1)).toContain("Use a positive value");
    expect(request(2)).toContain("OCR_PRIVATE");
    expect(request(2)).toContain("data:image/jpeg;base64,YWJj");
    expect(request(3)).not.toMatch(/OCR_PRIVATE|YWJj/);
    expect(JSON.stringify({ events, saved })).not.toMatch(/OCR_PRIVATE|YWJj/);
  });

  const askUserCall = (id: string, args: Record<string, unknown>) => modelReply({
    tool_calls: [{ index: 0, id, type: "function", function: { name: "ask_user", arguments: JSON.stringify(args) } }],
  }, "tool_calls");
  const choices = [{ label: "A", description: "first" }, { label: "B", description: "second" }];

  it.each([
    { kind: "encoded array", options: JSON.stringify(choices) },
    { kind: "array of strings", options: ["PRIVATE", "B"] },
  ])("explains rejected ask_user options ($kind) before a corrected call", async ({ options }) => {
    const ask = vi.fn(async () => ({ answer: "A" }));
    const question = "Choose PRIVATE";
    fetchModel.mockResolvedValueOnce(askUserCall("invalid", { question, options }))
      .mockResolvedValueOnce(askUserCall("valid", { question, options: choices }))
      .mockResolvedValueOnce(modelReply({ content: "done" }));
    const run = await plan().withTool(new AskUserTool(ask)).build();
    const events = await collect(run.run("choose", "host-question"));
    const feedback = JSON.parse(String(fetchModel.mock.calls[1][1]?.body)).messages.at(-1);
    expect(feedback).toMatchObject({ role: "tool", tool_call_id: "invalid" });
    expect(feedback.content).toMatch(/options.*array.*label.*description/);
    expect(feedback.content).not.toContain("PRIVATE");
    expect(ask).toHaveBeenCalledOnce();
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ question, options: choices }));
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "done" });
  });

  it("accepts a free-text ask_user question without options", async () => {
    const ask = vi.fn(async () => ({ answer: "reply" }));
    fetchModel.mockResolvedValueOnce(askUserCall("free", { question: "What next?" }))
      .mockResolvedValueOnce(modelReply({ content: "done" }));
    const run = await plan().withTool(new AskUserTool(ask)).build();
    await collect(run.run("ask", "host-free-text"));
    expect(ask).toHaveBeenCalledOnce();
    expect(JSON.parse(String(fetchModel.mock.calls[1][1]?.body)).messages.at(-1))
      .toMatchObject({ role: "tool", content: "User answered: reply" });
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

  it("accepts steering while a shell job waits and stops the old process before replacing it", async () => {
    const pidFile = join(directory, "command.pid");
    const target = join(directory, "result.txt");
    const script = join(directory, "wait.cjs");
    await writeFile(script, [
      'const fs = require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `setTimeout(() => fs.writeFileSync(${JSON.stringify(target)}, "old command"), 15_000);`,
    ].join("\n"));
    const replacement = join(directory, "replace.cjs");
    await writeFile(replacement,
      `require("node:fs").writeFileSync(${JSON.stringify(target)}, "replacement");`);

    const messages: import("@agent/core").Message[] = [];
    let jobId = "";
    let pid: number;
    fetchModel
      .mockResolvedValueOnce(bashCall("old", { command: `"${process.execPath}" "${script}"`, yield_time_ms: 50 }))
      .mockResolvedValueOnce(modelReply({ content: "Waiting for the job" }))
      .mockImplementationOnce(async (_url, options) => {
        const request = JSON.parse(String(options?.body));
        expect(request.messages).toContainEqual(expect.objectContaining({
          role: "user", content: "Cancel the wait and save the replacement now",
        }));
        expect(() => process.kill(pid, 0)).not.toThrow();
        return bashCall("new", { command: `"${process.execPath}" "${replacement}"`, replace_job_id: jobId });
      })
      .mockResolvedValueOnce(modelReply({ content: "Replacement saved" }));

    const run = await plan().withSessionStore({
      get: async () => ({ messages }),
      addMessage: async (_sessionId, message) => { messages.push(message); },
    }).build();
    const events: AgentEvent[] = [];
    for await (const event of run.run("Wait before writing", "background-steering")) {
      events.push(event);
      if (event.type === "tool_result" && event.result.metadata?.status === "running") {
        jobId = String(event.result.metadata.jobId);
      }
      if (event.type === "runtime_progress" && event.progressId === "ca-bash-wait") {
        await vi.waitFor(async () => { pid = Number(await readFile(pidFile, "utf8")); }, { timeout: 1500 });
        messages.push({ role: "user", name: "__steer__", content: "Cancel the wait and save the replacement now" });
      }
    }
    expect(jobId).toMatch(/^[0-9a-f-]{36}$/);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "Replacement saved" });
    expect(() => process.kill(pid!, 0)).toThrow();
    expect(await readFile(target, "utf8")).toBe("replacement");
    expect(fetchModel).toHaveBeenCalledTimes(4);
  });

  it.each([
    { status: "completed", exitCode: 0, output: "background fixture output" },
    { status: "failed", exitCode: 1, output: "background fixture error" },
  ])("runs an inserted request and delivers a $status background result once", async ({ status, exitCode, output }) => {
    const script = join(directory, "finish.cjs");
    const finish = join(directory, "finish.signal");
    await writeFile(script, [
      'const fs = require("node:fs");',
      `const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(finish)})) {`,
      "  clearInterval(timer);",
      `  console.${exitCode === 0 ? "log" : "error"}(${JSON.stringify(output)});`,
      `  process.exitCode = ${exitCode};`,
      "} }, 25);",
    ].join("\n"));
    const messages: import("@agent/core").Message[] = [];
    const observe = vi.fn();
    let waiting = 0;
    let jobId = "";
    fetchModel
      .mockResolvedValueOnce(bashCall("background", { command: `"${process.execPath}" "${script}"`, background: true }))
      .mockResolvedValueOnce(modelReply({ content: "Waiting for the result" }))
      .mockImplementationOnce(async (_url, options) => {
        expect(JSON.parse(String(options?.body)).messages).toContainEqual(expect.objectContaining({
          role: "user", content: "Run a quick command while the first one waits",
        }));
        return bashCall("independent", { command: "echo independent command" });
      })
      .mockImplementationOnce(async (_url, options) => {
        expect(JSON.parse(String(options?.body)).messages).toContainEqual(expect.objectContaining({
          role: "tool", content: expect.stringContaining("independent command"),
        }));
        await expect(readFile(finish)).rejects.toMatchObject({ code: "ENOENT" });
        return modelReply({ content: "Independent command finished" });
      })
      .mockResolvedValueOnce(bashCall("follow-up", { command: "echo follow-up result" }))
      .mockImplementationOnce(async () => bashCall("status", { action: "status", job_id: jobId }))
      .mockResolvedValueOnce(modelReply({ content: "Background result received" }));
    const run = await plan().withDiagnosticObserver(observe).withSessionStore({
      get: async () => ({ messages }),
      addMessage: async (_sessionId, message) => { messages.push(message); },
    }).build();
    const events: AgentEvent[] = [];
    for await (const event of run.run("Start a background command", "background-completion")) {
      events.push(event);
      if (event.type === "tool_result" && event.result.metadata?.status === "running") {
        jobId = String(event.result.metadata.jobId);
      }
      if (event.type === "runtime_progress" && event.progressId === "ca-bash-wait") {
        if (++waiting === 1) {
          messages.push({ role: "user", name: "__steer__", content: "Run a quick command while the first one waits" });
        } else {
          await writeFile(finish, "");
        }
      }
    }
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "Background result received" });
    expect(fetchModel).toHaveBeenCalledTimes(7);
    const requests = fetchModel.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).messages);
    expect(requests[4]).toContainEqual(expect.objectContaining({
      role: "user", content: expect.stringContaining(`Bash job ${jobId}: ${status}`),
    }));
    expect(JSON.stringify(requests[4])).toContain(output);
    expect(requests[5]).toContainEqual(expect.objectContaining({ role: "tool", content: expect.stringContaining("follow-up result") }));
    expect(JSON.stringify(requests[5])).not.toContain(output);
    const automaticDeliveryDiagnostics = observe.mock.calls.map(([, event]) => event)
      .filter(event => event.type === "request_context").slice(4, 6);
    expect(automaticDeliveryDiagnostics).toHaveLength(2);
    expect(JSON.stringify(automaticDeliveryDiagnostics)).not.toContain(output);
    expect(requests[6]).toContainEqual(expect.objectContaining({
      role: "tool", tool_call_id: "status", content: expect.stringContaining(output),
    }));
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
