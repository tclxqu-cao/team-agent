import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it } from "vitest";
import { extractThenDelete, type ExtractionReceipt } from "@agent/memory";
import { MemoryHttp } from "./http.js";
import { DocumentMemory } from "./documents.js";
import { OpenVikingMemoryDocuments, OpenVikingTemporaryExtraction } from "./openviking.js";

it("sends complete message batches and deletes their temporary OpenViking session only after completion", async () => {
  const batches: Array<Array<{ role: string; content: string }>> = [];
  let active = false;
  let completed = false;
  const server = createServer(async (request, response) => {
    const route = request.method + " " + request.url;
    let result: unknown = {};
    if (route === "GET /api/v1/sessions/turn") {
      if (!active) response.statusCode = 404;
    } else if (route === "POST /api/v1/sessions") {
      active = true;
    } else if (route === "POST /api/v1/sessions/turn/messages/batch") {
      const bytes: Buffer[] = [];
      for await (const chunk of request) bytes.push(chunk);
      batches.push(JSON.parse(Buffer.concat(bytes).toString()).messages);
    } else if (route === "POST /api/v1/sessions/turn/commit") {
      result = { archived: true, task_id: "task" };
    } else if (route === "GET /api/v1/tasks/task") {
      completed = true;
      result = { status: "completed" };
    } else if (route === "DELETE /api/v1/sessions/turn" && completed) {
      active = false;
    } else {
      response.statusCode = 400;
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing local test server port");
    const engine = new OpenVikingTemporaryExtraction(new MemoryHttp(`http://127.0.0.1:${address.port}`));
    const initial: ExtractionReceipt = { sessionId: "turn", stage: "created" };
    let receipt = initial;
    const messages = Array.from({ length: 101 }, (_, i) => ({ role: "user" as const, content: `message ${i}` }));
    await extractThenDelete(engine, initial, messages, async next => { receipt = next; });
    expect(batches.map(batch => batch.length)).toEqual([100, 1]);
    expect(batches.flat()).toEqual(messages);
    expect(receipt.stage).toBe("complete");
    expect(active).toBe(false);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  }
});

it("exposes native preferences only to searches with global scope and ignores OpenViking sidecars", async () => {
  const requests: string[] = [];
  const preference = "viking://user/default/memories/preferences/default/mobile.md";
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://localhost");
    requests.push(url.pathname + " " + (url.searchParams.get("uri") ?? ""));
    let result: unknown = {};
    if (url.pathname === "/api/v1/search/find") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const { target_uri } = JSON.parse(Buffer.concat(chunks).toString());
      result = target_uri.includes("viking://~/memories/preferences") ? { memories: [{ uri: preference }] } : {
        memories: [{ uri: target_uri[0] + "/.abstract.md" }],
      };
    } else if (url.pathname === "/api/v1/content/read") {
      expect(url.searchParams.get("uri")).toBe("viking://~/memories/preferences/default/mobile.md");
      expect(url.searchParams.get("raw")).toBeNull();
      result = "Use a real screenshot in every review";
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing local test server port");
    const store = new DocumentMemory(new OpenVikingMemoryDocuments(new MemoryHttp("http://127.0.0.1:" + address.port)));
    expect(await store.search("mobile review", { scopes: [{ scope: "project", scopeId: "/repo" }] })).toEqual([]);
    expect(requests.every(request => !request.includes("preferences"))).toBe(true);
    const hits = await store.search("mobile review", { scopes: [{ scope: "global", scopeId: "" }] });
    expect(hits).toHaveLength(1);
    expect(hits[0].entry.content).toContain("real screenshot");
    expect(requests.filter(request => request.startsWith("/api/v1/content/read"))).toHaveLength(1);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  }
});
