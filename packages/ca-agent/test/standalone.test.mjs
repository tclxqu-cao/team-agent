import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getDatabase, SQLiteSessionStore } from "@agent/core";
import { CaAgentClient } from "../dist/sdk.js";
import { NativeRuntimeBrokerHost, createNativeRuntimeBrokerClient, CaRuntimeAdapter, UnifiedSessionService } from "../../native-runtime/dist/index.js";

test("standalone CA, CLI and AgentRoam broker share a persisted session", { timeout: 30_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "ca-test-"));
  const seen = [];
  const provider = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    let payload = "";
    for await (const chunk of req) payload += chunk;
    const messages = JSON.parse(payload).messages;
    const text = messages.findLast(message => message.role === "user").content;
    seen.push(text);
    if (text === "broker turn") await delay(30);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end("data: " + JSON.stringify({ choices: [{ delta: { content: "replied to " + text }, finish_reason: null }] }) + "\n\ndata: [DONE]\n\n");
  });
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  const env = {
    ...process.env, CA_AGENT_DATA_DIR: directory, CA_AGENT_MODEL: "fixture-model",
    CA_AGENT_BASE_URL: "http://127.0.0.1:" + provider.address().port + "/v1", CA_AGENT_API_KEY: "fixture",
  };
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const start = () => spawn(process.execPath, [cli, "serve"], { env, stdio: ["ignore", "ignore", "inherit"] });
  const client = new CaAgentClient(directory);
  const waitForCa = async () => {
    for (let i = 0; i < 100; i++) {
      try {
        await client.health();
        return;
      } catch {
        await delay(30);
      }
    }
    throw new Error("CA app server did not start");
  };
  let app = start();
  let host;
  const priorDirectory = process.env.CA_AGENT_DATA_DIR;
  process.env.CA_AGENT_DATA_DIR = directory;
  try {
    await waitForCa();
    const cwd = realpathSync(directory);
    const oldDirectory = join(directory, "legacy-server");
    const legacy = new SQLiteSessionStore(oldDirectory);
    const now = new Date().toISOString();
    await legacy.create({
      id: "legacy-session", title: "old CA", projectId: "", created: now, updated: now,
      status: "completed", metadata: {}, messages: [], events: [],
    });
    await legacy.addMessage("legacy-session", { role: "assistant", content: "preserved CA reply" });
    await legacy.addEvent("legacy-session", { type: "done", finalText: "preserved CA reply" });
    await legacy.create({
      id: "personal-agent:private", title: "private Bot", projectId: "", created: now, updated: now,
      status: "completed", metadata: { personalAgentBotId: "private" }, messages: [], events: [],
    });
    const input = { source: join(oldDirectory, ".agent-data/agent.db"), kind: "sqlite", cwd };
    assert.deepEqual(await client.importSessions(input), { imported: 1, existing: 0, active: 0, platformOwned: 1 });
    assert.deepEqual(await client.importSessions(input), { imported: 0, existing: 1, active: 0, platformOwned: 1 });
    const migrated = await client.getSession("legacy-session");
    assert.equal(migrated.messages[0].content, "preserved CA reply");
    assert.equal(migrated.events[0].type, "done");
    getDatabase(oldDirectory).close();

    const legacyTui = join(directory, "old-tui");
    await mkdir(legacyTui);
    await writeFile(join(legacyTui, "terminal-session.json"), JSON.stringify({
      id: "terminal-session", title: "old TUI", projectId: "", created: now, updated: now, status: "completed",
      metadata: {}, messages: [{ role: "user", content: "terminal question" }], events: [],
    }));
    assert.deepEqual(await client.importSessions({ source: legacyTui, kind: "tui", cwd }), { imported: 1, existing: 0, active: 0, platformOwned: 0 });
    assert.equal((await client.getSession("terminal-session")).messages[0].content, "terminal question");
    const session = await client.createSession({ cwd, title: "Existing CA session" });
    const processRun = spawn(process.execPath, [cli, "chat", "--session", session.id, "CLI turn"], { env });
    let output = "";
    let stderr = "";
    processRun.stdout.on("data", chunk => { output += chunk; });
    processRun.stderr.on("data", chunk => { stderr += chunk; });
    assert.equal((await once(processRun, "exit"))[0], 0, stderr);
    assert.match(output, /replied to CLI turn/);
    const before = await client.getSession(session.id);
    assert.equal(before.messages.at(-1).content, "replied to CLI turn");
    const terminal = spawn(process.execPath, [cli, "tui", "--session", session.id], { env });
    const terminalExit = once(terminal, "exit");
    let terminalOutput = "";
    let entered = 0;
    terminal.stdout.on("data", chunk => {
      terminalOutput += chunk;
      const prompts = terminalOutput.split("you> ").length - 1;
      if (prompts >= 1 && entered === 0) {
        entered = 1;
        terminal.stdin.write("TUI turn\n");
      } else if (prompts >= 2 && entered === 1) {
        entered = 2;
        terminal.stdin.end("/exit\n");
      }
    });
    const terminalTimeout = setTimeout(() => terminal.kill("SIGTERM"), 3000);
    try {
      assert.equal((await terminalExit)[0], 0, terminalOutput);
      assert.match(terminalOutput, /replied to CLI turn/);
      assert.match(terminalOutput, /replied to TUI turn/);
    } finally {
      clearTimeout(terminalTimeout);
    }
    const brokerDirectory = join("/tmp", "ca-broker-" + process.pid);
    host = new NativeRuntimeBrokerHost(brokerDirectory, new UnifiedSessionService([new CaRuntimeAdapter(client)], async () => []));
    await host.start();
    const broker = createNativeRuntimeBrokerClient({ directory: brokerDirectory });
    try {
      const match = (await broker.list()).find(entry => entry.nativeSessionId === session.id);
      assert.equal(match?.agentType, "customer-agent");
      const started = await broker.startRun(match.id, "broker turn", undefined, "web");
      for (let i = 0; i < 100; i++) {
        if ((await broker.snapshot(match.id, 0)).events.some(item => item.runId === started.runId && item.event.type === "done")) break;
        await delay(30);
      }
      const after = await broker.get(match.id, { limit: 20 });
      assert.equal(after.messages.at(-1).content, "replied to broker turn");
      assert.deepEqual(seen, ["CLI turn", "TUI turn", "broker turn"]);
      const exit = once(app, "exit");
      app.kill("SIGTERM");
      await exit;
      app = start();
      await waitForCa();
      assert.equal((await client.getSession(session.id)).messages.at(-1).content, "replied to broker turn");
    } finally {
      await host.stop();
      host = undefined;
      await rm(brokerDirectory, { recursive: true, force: true });
    }
  } finally {
    if (priorDirectory === undefined) delete process.env.CA_AGENT_DATA_DIR;
    else process.env.CA_AGENT_DATA_DIR = priorDirectory;
    if (host) await host.stop();
    if (app.exitCode === null && app.signalCode === null) {
      const exit = once(app, "exit");
      app.kill("SIGTERM");
      await exit;
    }
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
