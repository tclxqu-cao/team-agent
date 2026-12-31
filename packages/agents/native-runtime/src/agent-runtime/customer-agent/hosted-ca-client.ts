import { randomUUID } from "node:crypto";
import { openBrokerSocket, serializeBrokerError, toBrokerError, type BrokerResponse } from "../broker/protocol.js";
import { hostedCaUnavailable, type HostedCaHandler, type HostedCaRequest, type HostedCaResponse } from "./hosted-ca-protocol.js";

export interface HostedCaClientConnection {
  readonly closed: Promise<void>;
  close(): void;
}

export async function connectHostedCa(path: string, scope: string, handler: HostedCaHandler): Promise<HostedCaClientConnection> {
  const socket = await openBrokerSocket(path);
  const registrationId = randomUUID();
  const controller = new AbortController();
  const closed = new Promise<void>((resolve) => {
    socket.once("close", () => { controller.abort(); resolve(); });
  });
  const write = (message: HostedCaResponse) => {
    if (!socket.destroyed) socket.write(JSON.stringify(message) + "\n");
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { socket.destroy(); reject(hostedCaUnavailable()); }, 5_000);
      socket.once("close", () => { clearTimeout(timer); reject(hostedCaUnavailable()); });
      socket.on("error", reject);
      let registered = false;
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          try {
            if (!registered) {
              const response = JSON.parse(line) as BrokerResponse;
              if (response.id !== registrationId) throw hostedCaUnavailable();
              if (!response.ok) throw toBrokerError(response.error);
              clearTimeout(timer);
              registered = true;
              resolve();
              continue;
            }
            const request = JSON.parse(line) as HostedCaRequest & { id: string };
            void Promise.resolve().then(() => handler(
              request, event => write({ id: request.id, type: "event", event }), controller.signal,
            )).then(
              result => write({ id: request.id, type: "result", result }),
              error => write({ id: request.id, type: "error", error: serializeBrokerError(error) }),
            );
          } catch (error) {
            socket.destroy();
            reject(error);
            return;
          }
        }
      });
      socket.write(JSON.stringify({ id: registrationId, method: "registerHostedCa", params: { scope } }) + "\n");
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
  return { closed, close: () => socket.destroy() };
}
