import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { hostname } from "node:os";
import { join } from "node:path";
import { readFile, rm } from "node:fs/promises";
import {
  readServiceConfig,
  resolveServicePaths,
  writePrivateJson,
  writePrivateText,
} from "../service/service-files.js";

export type AccountAction = "login" | "register" | "status" | "logout";

export interface CloudAccountConfig {
  version: 1;
  serverUrl: string;
  installationId: string;
  accountId: string;
  deviceId: string;
  nodeId: string;
  deviceName: string;
  platform: string;
  capabilities: string[];
  loggedInAt: string;
}

export interface CloudAccountPaths {
  accountPath: string;
  installationPath: string;
  tokenPath: string;
}

interface LoginOptions {
  serverUrl: string;
  dataDir: string;
  mode?: "login" | "register";
  log?: (line: string) => void;
  openBrowser?: (url: string) => Promise<void>;
  request?: typeof fetch;
  callbackTimeoutMs?: number;
}

interface ExchangeResponse {
  accountId: string;
  deviceId: string;
  nodeId: string;
  deviceToken: string;
}

export function cloudAccountPaths(dataDir: string): CloudAccountPaths {
  const root = join(dataDir, "cloud");
  return {
    accountPath: join(root, "account.json"),
    installationPath: join(root, "installation-id"),
    tokenPath: join(root, "device-token"),
  };
}

export function normalizeCloudServer(value: string): string {
  const url = new URL(value);
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1";
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("服务器地址必须是 HTTPS 根地址，开发环境可使用本机 HTTP 地址");
  }
  return url.origin;
}

async function installationId(path: string): Promise<string> {
  try {
    const value = (await readFile(path, "utf8")).trim();
    if (/^[A-Za-z0-9_-]{43}$/.test(value)) return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const value = randomBytes(32).toString("base64url");
  await writePrivateText(path, `${value}\n`);
  return value;
}

export async function readCloudAccount(dataDir: string): Promise<CloudAccountConfig | null> {
  try {
    const value = JSON.parse(await readFile(cloudAccountPaths(dataDir).accountPath, "utf8")) as CloudAccountConfig;
    if (value.version !== 1 || !value.serverUrl || !value.deviceId || !value.nodeId) throw new Error("账号配置无效");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function loginCloudAccount(options: LoginOptions): Promise<CloudAccountConfig> {
  const log = options.log ?? console.log;
  const request = options.request ?? fetch;
  const mode = options.mode ?? "login";
  const serverUrl = normalizeCloudServer(options.serverUrl);
  const paths = cloudAccountPaths(options.dataDir);
  const installId = await installationId(paths.installationPath);
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(24).toString("base64url");
  const deviceName = hostname().trim().slice(0, 80) || "AgentRoam device";
  const platform = `${process.platform}-${process.arch}`;
  const capabilities = ["agent-sessions", "computer-use"];

  const callback = await new Promise<{ code: string; close: () => Promise<void> }>((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      reject(new Error("登录等待超时，请重新执行 agentroam account login"));
    }, options.callbackTimeoutMs ?? 5 * 60_000);
    const server = createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const returnedState = url.searchParams.get("state");
      const code = url.searchParams.get("code");
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      });
      res.end("<!doctype html><meta name=viewport content='width=device-width'><style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#eef4f6;color:#172226}main{padding:28px;border-radius:24px;background:#fff;box-shadow:0 20px 60px #263d461f}</style><main><h1>登录完成</h1><p>可以关闭此页面，返回 AgentRoam。</p></main>");
      clearTimeout(timer);
      server.close();
      if (returnedState !== state || !code) {
        reject(new Error("登录回调校验失败"));
        return;
      }
      resolve({ code, close: async () => undefined });
    });
    server.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        clearTimeout(timer);
        server.close();
        reject(new Error("无法启动本机登录回调"));
        return;
      }
      const callbackUrl = `http://127.0.0.1:${address.port}/callback`;
      const authorize = new URL("/auth/device", serverUrl);
      authorize.searchParams.set("callback", callbackUrl);
      authorize.searchParams.set("code_challenge", challenge);
      authorize.searchParams.set("state", state);
      authorize.searchParams.set("installation_id", installId);
      authorize.searchParams.set("device_name", deviceName);
      authorize.searchParams.set("platform", platform);
      let browserUrl = authorize;
      if (mode === "register") {
        browserUrl = new URL("/register", serverUrl);
        browserUrl.searchParams.set("next", `${authorize.pathname}${authorize.search}`);
      }
      log(mode === "register" ? "正在浏览器中打开服务器注册页…" : "正在浏览器中打开服务器登录页…");
      void (options.openBrowser ?? openSystemBrowser)(browserUrl.toString()).catch(error => {
        clearTimeout(timer);
        server.close();
        reject(error);
      });
    });
  });

  try {
    const response = await request(new URL("/api/cloud-auth/oauth/exchange", serverUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: callback.code,
        codeVerifier: verifier,
        installationId: installId,
        deviceName,
        platform,
        capabilities,
      }),
    });
    const body = await response.json().catch(() => null) as Partial<ExchangeResponse> & { error?: { message?: string } };
    if (!response.ok || !body.deviceToken || !body.deviceId || !body.nodeId || !body.accountId) {
      throw new Error(body?.error?.message || `服务器登录兑换失败（HTTP ${response.status}）`);
    }
    const config: CloudAccountConfig = {
      version: 1,
      serverUrl,
      installationId: installId,
      accountId: body.accountId,
      deviceId: body.deviceId,
      nodeId: body.nodeId,
      deviceName,
      platform,
      capabilities,
      loggedInAt: new Date().toISOString(),
    };
    await writePrivateText(paths.tokenPath, `${body.deviceToken}\n`);
    await writePrivateJson(paths.accountPath, config);
    return config;
  } finally {
    await callback.close();
  }
}

export async function logoutCloudAccount(dataDir: string, request: typeof fetch = fetch): Promise<{ localRemoved: true; serverRevoked: boolean }> {
  const paths = cloudAccountPaths(dataDir);
  const config = await readCloudAccount(dataDir);
  let token = "";
  try {
    token = (await readFile(paths.tokenPath, "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let serverRevoked = false;
  if (config && token) {
    try {
      const response = await request(new URL("/api/cloud-auth/devices/self", config.serverUrl), {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
      serverRevoked = response.ok;
    } catch {}
  }
  await Promise.all([
    rm(paths.accountPath, { force: true }),
    rm(paths.tokenPath, { force: true }),
  ]);
  return { localRemoved: true, serverRevoked };
}

export async function runAccountCommand(input: {
  action: AccountAction;
  dataDir: string;
  serverUrl?: string;
  log?: (line: string) => void;
}): Promise<void> {
  const log = input.log ?? console.log;
  if (input.action === "login" || input.action === "register") {
    if (!input.serverUrl) throw new Error(`account ${input.action} 需要 --server https://你的服务器`);
    const config = await loginCloudAccount({
      serverUrl: input.serverUrl,
      dataDir: input.dataDir,
      mode: input.action,
      log,
    });
    log(`✓ 已登录 ${config.serverUrl}`);
    log(`账号：${config.accountId}`);
    log(`设备：${config.deviceName}（${config.nodeId}）`);
    return;
  }
  if (input.action === "status") {
    const config = await readCloudAccount(input.dataDir);
    if (!config) {
      log("未登录云端账号");
      return;
    }
    const service = await readServiceConfig(resolveServicePaths(undefined, input.dataDir));
    log(`服务器：${config.serverUrl}`);
    log(`账号：${config.accountId}`);
    log(`设备：${config.deviceName}（${config.nodeId}）`);
    log(`后台服务：${service ? "已配置" : "未安装"}`);
    return;
  }
  const result = await logoutCloudAccount(input.dataDir);
  log(result.serverRevoked ? "✓ 已退出并撤销服务器上的设备" : "✓ 已清除本机登录；服务器离线，设备可稍后在手机端撤销");
}

async function openSystemBrowser(url: string): Promise<void> {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
