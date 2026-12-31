import { createServer, request } from "node:http";
import { readAccountDevices, invokeAccountDevice } from "../../devices/application/device-router.mjs";

const actions = new Set(["catalog", "status", "projects", "sessions", "history", "dispatch", "job", "computer"]);
const maxCommandBytes = 64 * 1024;
const maxReplyBytes = 32 * 1024 * 1024;

/** Each socket is mounted in one account container. The owner comes from the listener. */
export async function listenWorkspaceDeviceBridge({ socketPath, userId, auth, directory, sharing = null }) {
  const server = createServer(async (req, res) => {
    const json = (status, body) => {
      const data = JSON.stringify(body);
      res.writeHead(status, {
        "content-type": "application/json", "content-length": Buffer.byteLength(data), "cache-control": "no-store",
      }).end(data);
    };
    if (req.method === "GET" && req.url === "/devices") {
      try { json(200, { result: readAccountDevices(auth, directory, userId) }); }
      catch { json(503, { error: { message: "设备目录暂不可用" } }); }
      return;
    }
    if (req.method !== "POST" || (req.url !== "/call" && !(sharing && req.url === "/sharing"))) {
      json(404, { error: { message: "设备操作不存在" } });
      return;
    }
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > (req.url === "/sharing" ? 2 * 1024 * 1024 : maxCommandBytes)) {
          json(413, { error: { message: "设备请求过大" } });
          return;
        }
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (req.url === "/sharing") {
        json(200, { result: sharing.host({ userId, node: "workspace", name: auth.accountDisplayName(userId) }, body) });
        return;
      }
      if (typeof body.deviceId !== "string" || !actions.has(body.command?.action)) {
        json(400, { error: { message: "设备请求无效" } });
        return;
      }
      const result = await invokeAccountDevice(auth, directory, userId, body.deviceId, body.command, controller.signal);
      if (!res.destroyed) json(200, { result });
    } catch (error) {
      if (!res.destroyed) json(409, { error: {
        message: error?.message || "设备请求失败", code: error?.code, recovery: error?.recovery,
      } });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return () => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

/** @param {string} socketPath @param {string} action @param {object | null} [body] @param {AbortSignal} [signal] */
export function requestWorkspaceDevices(socketPath, action, body = null, signal) {
  const payload = body ? JSON.stringify(body) : "";
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, path: action, method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(65_000)]) : AbortSignal.timeout(65_000),
    }, async response => {
      try {
        let size = 0;
        const chunks = [];
        for await (const chunk of response) {
          size += chunk.length;
          if (size > maxReplyBytes) throw new Error("设备响应过大");
          chunks.push(chunk);
        }
        const reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (response.statusCode !== 200 || !("result" in reply)) {
          throw Object.assign(new Error(reply.error?.message ?? "设备桥接不可用"), reply.error);
        }
        resolve(reply.result);
      } catch (error) { reject(error); }
    });
    req.once("error", reject);
    req.end(payload);
  });
}
