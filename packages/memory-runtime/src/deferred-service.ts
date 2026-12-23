import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, request as upstreamRequest } from "node:http";
import type { AddressInfo } from "node:net";

export async function deferLocalService(
  token: string, start: () => Promise<string>,
  options: { embedding?: boolean; warn?: (message: string) => void } = {},
) {
  let backend: string | undefined;
  let starting: Promise<void> | undefined;
  let retryAt = 0;
  let closed = false;
  const authorized = Buffer.from(token);
  const warm = () => {
    if (closed || backend || starting || Date.now() < retryAt) return;
    starting = start().then(endpoint => { backend = endpoint; }).catch(error => {
      retryAt = Date.now() + 15_000;
      if (!closed) options.warn?.(`Memory engine preparation failed: ${error instanceof Error ? error.message : "unknown error"}`);
    }).finally(() => { starting = undefined; });
  };
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "ok", healthy: true, modelReady: !!backend }));
      return;
    }
    const credential = options.embedding ? request.headers.authorization?.replace(/^Bearer /, "") : request.headers["x-api-key"];
    const key = Buffer.from(String(credential || ""));
    if (key.length !== authorized.length || !timingSafeEqual(key, authorized)) {
      response.writeHead(401).end();
      return;
    }
    const path = request.url || "/";
    if (options.embedding ? path !== "/v1/embeddings" || request.method !== "POST" : !path.startsWith("/api/v1/")) {
      response.writeHead(404).end();
      return;
    }
    if (!backend) {
      warm();
      request.resume();
      response.writeHead(503, { "content-type": "application/json", "retry-after": "5" });
      response.end(JSON.stringify({ status: "error", code: starting ? "MODEL_PREPARING" : "MODEL_UNAVAILABLE" }));
      return;
    }
    const outgoing = upstreamRequest(backend, { path, method: request.method, headers: { ...request.headers, host: new URL(backend).host } },
      upstream => {
        response.writeHead(upstream.statusCode ?? 502, upstream.headers);
        upstream.pipe(response);
      });
    outgoing.on("error", () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(503).end();
    });
    response.once("close", () => outgoing.destroy());
    request.pipe(outgoing);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    warm,
    close: () => new Promise<void>(resolve => {
      closed = true;
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
