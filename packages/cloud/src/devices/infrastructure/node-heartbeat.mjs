import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { cloudDeviceRelayOrigin } from "../application/relay-policy.js";

const DEFAULT_INTERVAL_MS = 15_000;

export function resolveCloudNodeDataDir(serverBaseDir) {
  return process.env.AGENTROAM_DEV_ACCOUNT_DATA_DIR?.trim()
    || process.env.AGENTROAM_DATA_DIR?.trim()
    || dirname(serverBaseDir);
}

function accountRoot(dataDir) {
  return resolve(dataDir, "cloud");
}

function normalizeServer(value) {
  const url = new URL(value);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("invalid cloud account server");
  }
  return url.origin;
}

export async function readCloudNodeAccount(dataDir) {
  const root = accountRoot(dataDir);
  try {
    const [accountSource, tokenSource] = await Promise.all([
      readFile(join(root, "account.json"), "utf8"),
      readFile(join(root, "device-token"), "utf8"),
    ]);
    const account = JSON.parse(accountSource);
    const token = tokenSource.trim();
    if (account?.version !== 1 || typeof account.serverUrl !== "string"
      || typeof account.accountId !== "string" || typeof account.nodeId !== "string"
      || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    return {
      accountId: account.accountId,
      nodeId: account.nodeId,
      serverUrl: normalizeServer(account.serverUrl),
      displayName: typeof account.displayName === "string" ? account.displayName.trim().slice(0, 100) : undefined,
      token,
      capabilities: Array.isArray(account.capabilities)
        ? account.capabilities.filter(value => typeof value === "string").slice(0, 40)
        : [],
    };
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError || error?.message === "invalid cloud account server") return null;
    throw error;
  }
}

/**
 * Keeps the server-side device record fresh while this node runs locally.
 * The token stays in this process and is never exposed through an API.
 */
export function createCloudNodeHeartbeat({
  dataDir,
  request = fetch,
  loadPublicUrl = () => readFile(join(dataDir, "tunnel.url"), "utf8").catch(() => ""),
  loadCatalog = async () => null,
  loadLanRoute = () => null,
  intervalMs = DEFAULT_INTERVAL_MS,
  log = console,
  now = () => new Date(),
}) {
  let timer = null;
  let running = false;
  let inFlight = null;
  let lastState = "idle";
  let lastSeenAt = null;
  let lastCatalogKey = null;
  let lastCatalog = null;
  let nextCatalogAt = 0;
  let verifiedRoute = null;

  const setState = (state, message) => {
    if (lastState === state) return;
    lastState = state;
    if (state === "online") log.info?.(`[CLOUD NODE] Connected to ${message}`);
    else if (state === "unauthorized") log.warn?.("[CLOUD NODE] Device authorization is no longer valid");
  };

  const sync = () => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const account = await readCloudNodeAccount(dataDir);
      if (!account) {
        lastSeenAt = null;
        setState("signed-out");
        return { state: "signed-out" };
      }
      try {
        const savedUrl = (await loadPublicUrl())?.trim();
        const key = account.serverUrl + ":" + account.nodeId + ":" + account.token;
        if (key !== lastCatalogKey) {
          lastCatalogKey = key;
          lastCatalog = null;
          nextCatalogAt = 0;
          verifiedRoute = null;
        }
        if (!savedUrl?.startsWith("https://") || verifiedRoute?.url !== savedUrl) {
          verifiedRoute = null;
          if (savedUrl?.startsWith("https://")) {
            const response = await request(new URL("/api/cloud-auth/devices/self", account.serverUrl), {
              headers: { authorization: `Bearer ${account.token}` },
              redirect: "error",
              signal: AbortSignal.timeout(4_000),
            }).catch(() => null);
            const status = response?.ok ? await response.json().catch(() => null) : null;
            if (status?.accountId === account.accountId && status.device?.id === account.nodeId
                && typeof status.relayOrigin === "string") {
              const origin = cloudDeviceRelayOrigin(account.nodeId, savedUrl, status.relayOrigin);
              if (origin) verifiedRoute = { url: savedUrl, origin };
            }
          }
        }
        const origin = verifiedRoute?.origin ?? null;
        let catalog;
        if (!origin) lastCatalog = null;
        if (origin && now().getTime() >= nextCatalogAt) {
          nextCatalogAt = now().getTime() + 60_000;
          const result = await loadCatalog().catch(() => null);
          const encoded = result && JSON.stringify(result);
          if (encoded && encoded !== lastCatalog) catalog = result;
        }
        const response = await request(
          new URL("/api/cloud-auth/devices/self/heartbeat", account.serverUrl),
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${account.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              capabilities: account.capabilities,
              seenAt: now().toISOString(),
              origin,
              lanRoute: loadLanRoute(),
              ...(catalog ? { catalog } : {}),
            }),
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
          },
        );
        if (response.status === 401 || response.status === 403) {
          lastSeenAt = null;
          setState("unauthorized");
          return { state: "unauthorized" };
        }
        if (!response.ok) {
          setState("unreachable", account.serverUrl);
          return { state: "unreachable", status: response.status };
        }
        const body = await response.json().catch(() => null);
        if (body?.device?.nodeId && body.device.nodeId !== account.nodeId) {
          lastSeenAt = null;
          setState("identity-mismatch");
          return { state: "identity-mismatch" };
        }
        if (catalog) lastCatalog = JSON.stringify(catalog);
        lastSeenAt = typeof body?.device?.lastSeenAt === "string" ? body.device.lastSeenAt : now().toISOString();
        setState("online", account.serverUrl);
        return { state: "online", lastSeenAt };
      } catch {
        setState("unreachable", account.serverUrl);
        return { state: "unreachable" };
      }
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  return {
    start() {
      if (running) return;
      running = true;
      void sync();
      timer = setInterval(() => void sync(), intervalMs);
      timer.unref?.();
    },
    stop() {
      running = false;
      if (timer) clearInterval(timer);
      timer = null;
    },
    sync,
    snapshot() {
      return { running, state: lastState, lastSeenAt };
    },
  };
}
