import { randomBytes } from "node:crypto";

export function createDesktopViewerAccess({ readAccount, locked, request = fetch, now = Date.now }) {
  const pending = new Map();

  const issue = (res, scope) => {
    const time = now();
    for (const [nonce, entry] of pending) if (entry.expires <= time) pending.delete(nonce);
    const status = pending.size >= 64 ? 429 : 200;
    let body = { error: { message: "远程桌面连接过多，请稍后重试" } };
    if (status === 200) {
      const nonce = randomBytes(32).toString("base64url");
      pending.set(nonce, { ...scope, expires: time + 20_000 });
      body = { nonce };
    }
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  const active = async (scope) => {
    if (locked()) return false;
    try {
      const account = await readAccount();
      if (!account || account.accountId !== scope.accountId || account.nodeId !== scope.deviceId) return false;
      const response = await request(new URL("/api/cloud-auth/devices/self/directory", account.serverUrl), {
        headers: { authorization: `Bearer ${account.token}` },
        redirect: "error", signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) return false;
      const { devices } = await response.json();
      return Array.isArray(devices) && devices.some(device => device.id === scope.sourceDeviceId) && !locked();
    } catch { return false; }
  };

  return {
    issue,
    async consume(nonce) {
      const scope = pending.get(nonce);
      if (!scope) return null;
      pending.delete(nonce);
      return scope.expires > now() && await active(scope) ? scope : null;
    },
    track(socket, scope) {
      let checking = false;
      let checkedAt = now();
      const timer = setInterval(async () => {
        if (locked()) { socket.terminate(); return; }
        if (checking || now() - checkedAt < 10_000) return;
        checkedAt = now();
        checking = true;
        try { if (!await active(scope)) socket.terminate(); }
        finally { checking = false; }
      }, 1000);
      timer.unref();
      socket.once("close", () => clearInterval(timer));
    },
  };
}
