import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const packageDirectory = fileURLToPath(new URL("..", import.meta.url));
const npm = (args, cwd) => process.env.npm_execpath?.endsWith("npm-cli.js")
  ? exec(process.execPath, [process.env.npm_execpath, ...args], { cwd, timeout: 90_000 })
  : exec("npm", args, { cwd, timeout: 90_000 });

test("the installed ca-agent tarball serves a turn and exports its own runtime types", { timeout: 120_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "ca-package-"));
  const provider = createServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    let payload = "";
    for await (const part of request) payload += part;
    const body = JSON.parse(payload);
    const user = body.messages.findLast(message => message.role === "user");
    const chunk = { choices: [{ delta: { content: `replied to ${user.content}` }, finish_reason: "stop" }] };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  let app;
  try {
    const { stdout } = await npm(["pack", "--json", "--pack-destination", directory], packageDirectory);
    const [{ filename }] = JSON.parse(stdout);
    const manifest = join(directory, "package.json");
    await writeFile(manifest, '{"private":true}');
    await npm(["install", "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org", join(directory, filename)], directory);

    const installed = createRequire(manifest);
    assert.throws(() => installed.resolve("@agent/core"), { code: "MODULE_NOT_FOUND" });
    const { CaRunPlan } = await import(pathToFileURL(installed.resolve("ca-agent/host")).href);
    assert.ok(new CaRunPlan().getToolRegistry());
    const { CaAgentClient } = await import(pathToFileURL(installed.resolve("ca-agent/sdk")).href);
    const compiler = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    await writeFile(join(directory, "consumer.mts"), `
      import { CaAgentClient, type CaRunRequest } from "ca-agent/sdk";
      import { CaRunPlan, ToolRegistry } from "ca-agent/host";
      const request: CaRunRequest = { id: "id", input: "hello" };
      void new CaAgentClient().startRun(request);
      const registry: ToolRegistry = new CaRunPlan().getToolRegistry();
      registry.getAll();
    `);
    await exec(process.execPath, [compiler, "--noEmit", "--strict", "--module", "nodenext", "consumer.mts"], { cwd: directory });

    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const data = resolve(directory, "data");
    const entry = resolve(directory, "node_modules/ca-agent/dist/cli.js");
    const env = {
      ...process.env,
      CA_AGENT_DATA_DIR: data,
      CA_AGENT_MODEL: "fixture",
      CA_AGENT_PROVIDER: "openai",
      CA_AGENT_API_KEY: "fixture",
      CA_AGENT_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`,
    };
    app = spawn(process.execPath, [entry, "serve"], { cwd: directory, env, stdio: ["ignore", "ignore", "inherit"] });
    const client = new CaAgentClient(data);
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { await client.health(); ready = true; break; } catch { await delay(30); }
    }
    assert.ok(ready, "the installed CA App Server must accept local connections");
    const { stdout: reply } = await exec(process.execPath, [entry, "chat", "tarball turn"], { cwd: directory, env, timeout: 10_000 });
    assert.match(reply, /replied to tarball turn/);
    const [session] = await client.listSessions();
    assert.equal((await client.getSession(session.id)).messages.at(-1).content, "replied to tarball turn");
  } finally {
    if (app?.exitCode === null && app.signalCode === null) {
      const exited = once(app, "exit");
      app.kill();
      await exited;
    }
    if (provider.listening) await new Promise(done => provider.close(done));
    await rm(directory, { recursive: true, force: true });
  }
});
