#!/usr/bin/env node
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { buildRuntime } from "../../bootstrap/runtime.js";
import { serveCaAgent } from "../app-server/http.js";
import { caDataDirectory } from "../protocol/local-address.js";
import { CaAgentClient } from "../sdk/index.js";
import { runTui } from "../tui/tui.js";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "data-dir": { type: "string" },
      session: { type: "string" },
      cwd: { type: "string" },
      model: { type: "string" },
      provider: { type: "string", default: "openai" },
      "base-url": { type: "string" },
      "legacy-db": { type: "string" },
      "legacy-tui": { type: "string" },
      help: { type: "boolean" },
    },
  });
  const [command, ...args] = positionals;
  if (values.help || !command) {
    process.stdout.write("ca-agent serve | configure --model MODEL | sessions | chat [--session ID] PROMPT | tui [--session ID] | import --legacy-db PATH | import --legacy-tui PATH\n");
    return;
  }
  const directory = caDataDirectory(values["data-dir"]);
  if (command === "serve") {
    const { service, settings, importSessions } = await buildRuntime(directory);
    const server = await serveCaAgent(directory, service, settings, importSessions);
    const stop = () => { server.closeAllConnections(); server.close(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return;
  }
  if (!["configure", "sessions", "chat", "tui", "import"].includes(command)) throw new Error("Unknown ca-agent command: " + command);
  if (command === "chat" && !args.length) throw new Error("Provide a prompt or use ca-agent tui");
  if (command === "configure" && !values.model) throw new Error("--model is required");
  const client = new CaAgentClient(directory);
  await client.connectOrStart();
  if (command === "configure") {
    await client.configure({
      provider: values.provider!, modelId: values.model!,
      baseUrl: values["base-url"], apiKey: process.env.CA_AGENT_API_KEY ?? process.env.OPENAI_API_KEY,
    });
    process.stdout.write("CA model configured.\n");
    return;
  }
  if (command === "import") {
    const sqlite = values["legacy-db"];
    const tui = values["legacy-tui"];
    if (Boolean(sqlite) === Boolean(tui)) throw new Error("Pass one of --legacy-db or --legacy-tui");
    const report = await client.importSessions({ source: resolve((sqlite ?? tui)!), kind: tui ? "tui" : "sqlite", cwd: resolve(values.cwd ?? process.cwd()) });
    process.stdout.write(JSON.stringify(report) + "\n");
    return;
  }
  if (command === "sessions") {
    process.stdout.write(JSON.stringify(await client.listSessions(), null, 2) + "\n");
    return;
  }
  const id = values.session ?? (await client.createSession({
    cwd: resolve(values.cwd ?? process.cwd()), title: args.join(" ").slice(0, 80) || "Terminal session",
  })).id;
  if (command === "tui") {
    await runTui(client, id);
    return;
  }
  const { runId } = await client.startRun({ id, input: args.join(" ") });
  process.stderr.write("CA session: " + id + "\n");
  const stop = () => { void client.abort(id).catch(() => undefined); };
  process.once("SIGINT", stop);
  try {
    for await (const { event } of client.events(id, runId)) {
      if (event.type === "text_chunk") process.stdout.write(String(event.text));
      if (event.type === "ask_user") {
        if (!process.stdin.isTTY) {
          await client.answer(String(event.questionId), "");
          continue;
        }
        const input = createInterface({ input: process.stdin, output: process.stderr });
        try {
          const options = Array.isArray(event.options) ? event.options.map(option => String(option.label)).join(" / ") : "";
          await client.answer(String(event.questionId), await input.question("\n" + event.question + (options && " [" + options + "]") + " "));
        } finally {
          input.close();
        }
      }
      if (event.type === "error") throw new Error(String(event.message));
    }
    process.stdout.write("\n");
  } finally {
    process.removeListener("SIGINT", stop);
  }
}

main().catch(error => {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
});
