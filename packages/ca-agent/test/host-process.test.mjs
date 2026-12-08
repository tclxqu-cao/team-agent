import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CaRunPlan } from "../dist/host.js";
import { CaAgentClient } from "../dist/sdk.js";

test("a gateway run executes inside the configured CA App Server and returns host tool results", { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "ca-host-test-"));
  const received = [];
  const provider = createServer(async (request, response) => {
    if (request.method !== "POST") { response.writeHead(404).end(); return; }
    const bytes = [];
    for await (const chunk of request) bytes.push(chunk);
    const body = JSON.parse(Buffer.concat(bytes).toString("utf8"));
    received.push(body);
    const result = body.messages.find(message => message.role === "tool");
    const delta = result ? { content: "CA got " + result.content } : { tool_calls: [{
      index: 0, id: "tool-1", type: "function", function: { name: "platform_lookup", arguments: "{}" },
    }] };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end("data: " + JSON.stringify({ choices: [{ delta, finish_reason: result ? "stop" : "tool_calls" }] }) + "\n\ndata: [DONE]\n\n");
  });
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  const previous = process.env.CA_AGENT_DATA_DIR;
  process.env.CA_AGENT_DATA_DIR = directory;
  const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "serve"], {
    env: process.env, stdio: "ignore",
  });
  const exited = once(child, "exit");
  try {
    const client = new CaAgentClient(directory);
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { await client.health(); ready = true; break; } catch { await delay(30); }
    }
    assert(ready, "CA App Server must be running in a child process");
    await client.configure({
      provider: "openai", modelId: "ca-process-profile", apiKey: "fixture",
      baseUrl: "http://127.0.0.1:" + provider.address().port + "/v1",
    });
    const tools = await client.toolCatalog();
    assert.ok(tools.some(tool => tool.name === "bash"));
    const approvals = [];
    let historyReads = 0;
    const conversation = {
      id: "platform-session", messages: [
        { role: "user", content: "prior platform message" },
        { role: "assistant", content: "prior platform reply" },
      ],
    };
    const plan = new CaRunPlan()
      .withWorkingDirectory(directory)
      .withSystemPrompt("Act as the configured Bot")
      .withSemanticSkillMatching(false)
      .withEnabledTools(["read_file"])
      .withSessionStore({
        get: async () => { historyReads += 1; return conversation; },
        addMessage: async (_id, message) => { conversation.messages.push(message); },
      })
      .withToolPermissionGate({
        authorize: async (name, _args, context) => {
          approvals.push({ name, sessionId: context.sessionId });
          return "allow";
        },
      });
    const agent = await plan.build();
    plan.getToolRegistry().register({
        name: "platform_lookup", description: "Looks up the configured workspace",
        parameters: { type: "object", properties: {} }, schema: { safeParse: () => ({ success: true }) },
        async execute(_args, context) { return { toolCallId: "", content: context.sessionId }; },
      });
    const events = [];
    for await (const event of agent.run("handle this turn", conversation.id)) events.push(event);

    assert.match(events.at(-1).finalText, /CA got platform-session/);
    assert.equal(received[0].model, "ca-process-profile");
    assert.ok(received[0].messages.some(message => message.content.includes("Act as the configured Bot")));
    assert.ok(received[0].messages.some(message => message.content === "prior platform message"));
    assert.ok(historyReads >= 1);
    assert.deepEqual(approvals, [{ name: "platform_lookup", sessionId: conversation.id }]);

    // Abort while CA is waiting on a platform approval and verify the host receives the terminal event.
    const pendingPlan = new CaRunPlan()
      .withWorkingDirectory(directory).withSemanticSkillMatching(false)
      .withToolPermissionGate({ authorize: (_name, _args, { signal }) => new Promise(resolve => {
        signal.addEventListener("abort", () => resolve("cancel"), { once: true });
      }) })
      .withTool({
        name: "platform_lookup", description: "This tool must not run after abort", parameters: {},
        schema: { safeParse: () => ({ success: true }) }, async execute() { assert.fail("unexpected tool execution"); },
      });
    const pending = await pendingPlan.build();
    let terminal;
    for await (const event of pending.run("stop this turn", conversation.id)) {
      if (event.type === "tool_call") pending.abort();
      terminal = event;
    }
    assert.equal(terminal.type, "turn_aborted");

    const interrupted = await pendingPlan.build();
    await assert.rejects(async () => {
      for await (const event of interrupted.run("interrupt this turn", conversation.id)) {
        if (event.type === "tool_call") child.kill("SIGKILL");
      }
    }, { code: "RUNTIME_INTERRUPTED" });
  } finally {
    if (previous === undefined) delete process.env.CA_AGENT_DATA_DIR;
    else process.env.CA_AGENT_DATA_DIR = previous;
    child.kill("SIGTERM");
    await exited;
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
