import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import type { CaRunRequest } from "../../domain/run/input.js";

/** Standalone CA can query the owning broker without loading its database or starting a new host. */
export async function recallSwitchedHistory(scope: NonNullable<CaRunRequest["historyRecall"]>, sessionId: string, input: unknown): Promise<{ totalMatches: number }> {
  const id = randomUUID();
  const nativeSessionId = `runtime:customer-agent:${Buffer.from(sessionId).toString("base64url")}`;
  const socket = createConnection(scope.socketPath);
  const lines = createInterface({ input: socket });
  try {
    return await new Promise((resolve, reject) => {
      socket.once("error", reject);
      socket.once("close", () => reject(new Error("History broker disconnected")));
      socket.once("connect", () => socket.write(JSON.stringify({
        id, method: "recallSessionHistory",
        params: { threadKey: scope.threadKey, recordId: scope.recordId, sessionId: nativeSessionId, input },
      }) + "\n"));
      lines.on("line", line => {
        try {
          const response = JSON.parse(line);
          if (response.id !== id) return;
          if (!response.ok) throw new Error(response.error?.message ?? "History lookup failed");
          if (typeof response.result?.totalMatches !== "number") throw new Error("Invalid history response");
          resolve(response.result);
        } catch (error) { reject(error); }
      });
      socket.setTimeout(30_000, () => reject(new Error("History lookup timed out")));
    });
  } finally {
    lines.close();
    socket.destroy();
  }
}
