import { readCloudNodeAccount } from "../infrastructure/node-heartbeat.mjs";

export function createCloudBrowserAccess(dataDir, request = fetch) {
  const checks = new Map();
  return async ({ accountId, nodeId, sessionId }) => {
    const key = JSON.stringify([accountId, nodeId, sessionId]);
    const existing = checks.get(key);
    if (existing && existing.expires > Date.now()) return existing.result;
    for (const [id, entry] of checks) if (entry.expires <= Date.now()) checks.delete(id);
    const result = (async () => {
      try {
        const account = await readCloudNodeAccount(dataDir);
        if (!account || account.accountId !== accountId || account.nodeId !== nodeId) return false;
        const response = await request(new URL("/api/cloud-auth/devices/self/browser-status", account.serverUrl), {
          method: "POST", headers: { authorization: "Bearer " + account.token, "content-type": "application/json" },
          body: JSON.stringify({ sessionId }), redirect: "error", signal: AbortSignal.timeout(3_000),
        });
        return response.ok && (await response.json()).active === true;
      } catch { return false; }
    })();
    checks.set(key, { result, expires: Date.now() + 5_000 });
    return result;
  };
}
