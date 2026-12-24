import { randomBytes } from "node:crypto";
import { createServer } from "node:http";

export async function providerMemoryCompletion(profile) {
  const { ModelRegistry } = await import("ca-agent/host");
  const provider = new ModelRegistry().createAndRegister(profile.provider, profile);
  return async ({ messages, signal }) => {
    const viaBrowser = profile.provider === "aihub";
    const input = viaBrowser
      ? [{ role: "user", content: messages.map(message => message.content).join("\n\n") }]
      : messages;
    let result = "";
    for await (const event of provider.streamChat(input, {
      signal, maxTokens: 1024, ...(viaBrowser ? { sessionId: "agentroam-memory-extraction" } : {}),
    })) {
      if (event.type === "error") throw new Error("Memory model request failed");
      if (event.type === "text_chunk") result += event.text;
    }
    return result;
  };
}

/** Use the same private OpenAI-compatible endpoint for the extraction queue and OpenViking. */
export async function startMemoryCompletionBridge(model, complete, retrieval = {}) {
  const token = randomBytes(32).toString("hex");
  let pending = Promise.resolve();
  const server = createServer(async (request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.headers.authorization !== `Bearer ${token}`) return response.writeHead(401).end("{}");
    const expanding = request.url === "/v1/wiki/expand" && retrieval.expand;
    const ranking = request.url === "/v1/wiki/rank" && retrieval.rank;
    const completing = request.url === "/v1/chat/completions" && complete;
    if (request.method !== "POST" || (!expanding && !ranking && !completing)) return response.writeHead(404).end("{}");
    const cancel = new AbortController();
    response.on("close", () => cancel.abort());
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        if (length > 1_048_576) return response.writeHead(413).end("{}");
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const run = operation => {
        const result = pending.then(() => {
          cancel.signal.throwIfAborted();
          return operation();
        });
        pending = result.then(() => {}, () => {});
        return result;
      };
      if (expanding || ranking) {
        if (typeof body.query !== "string" || !body.query.trim()) return response.writeHead(400).end("{}");
        const query = body.query.slice(0, 500);
        if (expanding) return response.end(JSON.stringify({ queries: await run(() => expanding(query, cancel.signal)) }));
        if (!Array.isArray(body.documents) || body.documents.length > 24 || body.documents.some(text => typeof text !== "string")) {
          return response.writeHead(400).end("{}");
        }
        const documents = body.documents.map(text => text.slice(0, 800));
        return response.end(JSON.stringify({ scores: await run(() => ranking(query, documents, cancel.signal)) }));
      }
      const { messages } = body;
      if (!Array.isArray(messages) || !messages.length || messages.some(message =>
        !["system", "user", "assistant"].includes(message?.role) || typeof message.content !== "string")) {
        return response.writeHead(400).end("{}");
      }
      const content = await run(() => completing({ messages, signal: cancel.signal }));
      if (body.stream) {
        response.setHeader("Content-Type", "text/event-stream");
        const chunk = { object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] };
        return response.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      }
      response.end(JSON.stringify({ object: "chat.completion", model, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }));
    } catch {
      if (!response.destroyed) response.writeHead(502).end('{"error":{"message":"Memory model request failed"}}');
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { url: `http://127.0.0.1:${server.address().port}/v1`, model, token,
    close() { server.close(); server.closeAllConnections(); } };
}
