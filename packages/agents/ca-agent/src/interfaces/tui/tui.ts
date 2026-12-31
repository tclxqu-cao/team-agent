import { createInterface } from "node:readline/promises";
import type { CaAgentClient } from "../sdk/index.js";

export async function runTui(client: CaAgentClient, sessionId: string) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const session = await client.getSession(sessionId);
  process.stdout.write("CA session " + sessionId + "\n");
  for (const message of session.messages) {
    if (message.role === "user" || message.role === "assistant") {
      process.stdout.write(message.role + "> " + message.content + "\n");
    }
  }
  let running = false;
  const abort = () => {
    if (running) void client.abort(sessionId).catch(() => undefined);
    else terminal.close();
  };
  terminal.on("SIGINT", abort);
  try {
    while (true) {
      const input = await terminal.question("you> ").catch(() => null);
      if (input === null || input.trim() === "/exit") return;
      if (!input.trim()) continue;
      try {
        const { runId } = await client.startRun({ id: sessionId, input });
        running = true;
        process.stdout.write("ca> ");
        for await (const { event } of client.events(sessionId, runId)) {
          if (event.type === "text_chunk") process.stdout.write(String(event.text));
          if (event.type === "error") process.stdout.write("\n" + String(event.message));
          if (event.type === "ask_user") {
            const options = Array.isArray(event.options) ? event.options.map(option => String(option.label)).join(" / ") : "";
            const answer = await terminal.question("\n" + event.question + (options && " [" + options + "]") + " ");
            await client.answer(String(event.questionId), answer);
          }
        }
        process.stdout.write("\n");
      } catch (error) {
        process.stdout.write("\n" + (error instanceof Error ? error.message : "CA run failed") + "\n");
      } finally {
        running = false;
      }
    }
  } finally {
    terminal.close();
  }
}
