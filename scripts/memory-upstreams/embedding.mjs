import { createServer } from "node:http";
import { getLlama } from "node-llama-cpp";

const [modelPath, portText] = process.argv.slice(2);
const token = process.env.AGENTROAM_EMBEDDING_TOKEN;
if (!modelPath || !token || !Number.isInteger(Number(portText))) throw new Error("Invalid local embedding service configuration");
const llama = await getLlama({ logLevel: "error" });
const model = await llama.loadModel({ modelPath });
const context = await model.createEmbeddingContext({ contextSize: 2048 });
let inFlight = Promise.resolve();
const server = createServer(async (request, response) => {
  response.setHeader("Content-Type", "application/json");
  if (request.headers.authorization !== `Bearer ${token}`) {
    response.writeHead(401).end("{}");
    return;
  }
  if (request.method === "GET" && request.url === "/health") {
    response.end(JSON.stringify({ healthy: true, status: "ok" }));
    return;
  }
  if (request.method !== "POST" || request.url !== "/v1/embeddings") {
    response.writeHead(404).end("{}");
    return;
  }
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 2_000_000) {
        response.writeHead(413).end("{}");
        return;
      }
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const texts = Array.isArray(body.input) ? body.input : [body.input];
    if (!texts.length || texts.length > 100 || texts.some(text => typeof text !== "string" || !text.trim())) {
      response.writeHead(400).end('{"error":{"message":"Expected text embedding inputs"}}');
      return;
    }
    const embedded = inFlight.then(async () => {
      const data = [];
      for (const [index, text] of texts.entries()) {
        const result = await context.getEmbeddingFor(text.slice(0, 8_000));
        data.push({ object: "embedding", index, embedding: Array.from(result.vector) });
      }
      return data;
    });
    inFlight = embedded.then(() => {}, () => {});
    response.end(JSON.stringify({ object: "list", model: body.model, data: await embedded, usage: { prompt_tokens: 0, total_tokens: 0 } }));
  } catch {
    response.writeHead(500).end('{"error":{"message":"Local embedding failed"}}');
  }
});
server.listen(Number(portText), "127.0.0.1");
