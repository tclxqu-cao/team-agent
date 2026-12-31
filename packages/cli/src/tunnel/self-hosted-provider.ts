import { constants, createHash, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { link, readFile, unlink } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { WebSocket, createWebSocketStream } from "ws";
import { cloudAccountPaths, readCloudAccount } from "../account/cloud-account.js";
import { writePrivateText } from "../service/service-files.js";
import type { TunnelHandle, TunnelProvider } from "./tunnel-provider.js";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const publicKeyPattern = /^[A-Za-z0-9_-]{1,1024}$/;

export function relayOrigin(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.pathname !== "/" ||
      url.search || url.hash || !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(url.hostname)) {
    throw new Error("自建 HTTPS 入口需要一个 HTTPS 域名");
  }
  return url;
}

export function readDefaultRelayUrl(): string | null {
  const configured = process.env.AGENTROAM_HTTPS_RELAY_URL?.trim();
  if (configured) return configured;
  const path = new URL("../self-hosted-relay.json", import.meta.url);
  try {
    const url: unknown = JSON.parse(readFileSync(path, "utf8")).url;
    return typeof url === "string" ? url : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

export function hasCloudRelayAccount(dataDir: string): boolean {
  return existsSync(cloudAccountPaths(dataDir).accountPath);
}

export class RelayAccountError extends Error {}

// A sleeping computer can miss the server closing its socket. Probe only when
// the usual 15-second relay heartbeat is missing, then fail a silent connection.
export function watchRelayControl(control: WebSocket): void {
  let responsive = false;
  let probing = false;
  const received = () => { responsive = true; };
  control.on("ping", received);
  control.on("pong", received);
  const timer = setInterval(() => {
    if (control.readyState !== WebSocket.OPEN) return;
    if (!responsive && probing) return control.terminate();
    probing = !responsive;
    responsive = false;
    if (probing) control.ping();
  }, 20_000);
  timer.unref();
  control.once("close", () => {
    clearInterval(timer);
    control.off("ping", received);
    control.off("pong", received);
  });
}

async function installationToken(dataDir: string): Promise<string> {
  const path = join(dataDir, "relay", "identity");
  const existing = await readToken(path);
  if (existing) return existing;
  const temporary = `${path}.${randomBytes(8).toString("hex")}.pending`;
  await writePrivateText(temporary, randomBytes(32).toString("base64url"));
  try {
    await link(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await unlink(temporary);
  }
  const token = await readToken(path);
  if (!token) throw new Error("自建 HTTPS 入口的本机身份未能保存");
  return token;
}

async function readToken(path: string): Promise<string | null> {
  const token = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (token !== null && !tokenPattern.test(token)) throw new Error("自建 HTTPS 入口的本机身份文件无效");
  return token;
}

export class SelfHostedTunnelProvider implements TunnelProvider {
  constructor(
    private readonly url: string | null,
    private readonly dataDir: string,
    private readonly dial: (url: URL, options: WebSocket.ClientOptions) => WebSocket = (url, options) => new WebSocket(url, options),
    private readonly useAccountOrigin = false,
  ) {}

  async start({ localUrl, signal }: { localUrl: string; signal: AbortSignal }): Promise<TunnelHandle> {
    let root = this.url ? relayOrigin(this.url) : null;
    const token = await installationToken(this.dataDir);
    const local = new URL(localUrl);
    if (local.protocol !== "http:" || local.hostname !== "127.0.0.1" || !local.port) {
      throw new Error("自建 HTTPS 入口只能转发本机 AgentRoam 服务");
    }
    const name = createHash("sha256").update(token).digest("hex").slice(0, 32);
    let subdomain = `d-${name}`;
    const account = await readCloudAccount(this.dataDir);
    if (this.useAccountOrigin && !account) throw new RelayAccountError("设备已退出登录。");
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (account) {
      try {
        const deviceToken = (await readFile(cloudAccountPaths(this.dataDir).tokenPath, "utf8")).trim();
        const status = await fetch(new URL("/api/cloud-auth/devices/self", account.serverUrl), {
          headers: { authorization: `Bearer ${deviceToken}` }, redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
        });
        if (this.useAccountOrigin && [401, 403, 404].includes(status.status)) {
          throw new RelayAccountError("设备授权已失效，请重新登录账号。");
        }
        const device = status.ok ? await status.json() : null;
        if (device?.accountId === account.accountId && device?.device?.id === account.deviceId
            && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(account.deviceId)) {
          const assigned = relayOrigin(device.relayOrigin);
          if (this.useAccountOrigin) root = assigned;
          if (assigned.origin === root?.origin) {
            headers["x-agentroam-cloud-device"] = deviceToken;
            subdomain = `d-${account.deviceId.replaceAll("-", "")}`;
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        if (this.useAccountOrigin) throw error;
      }
    }
    // Never report the installation's anonymous URL as a working account link.
    if (this.useAccountOrigin && !headers["x-agentroam-cloud-device"]) throw new Error("账号公网线路暂不可用");
    if (!root) throw new Error("自建 HTTPS 入口地址未配置");
    const publicUrl = `https://${subdomain}.${root.host}`;
    const relayHost = root.host;
    const options = { headers, handshakeTimeout: 8_000, maxPayload: 1024 * 1024, perMessageDeflate: false };
    const websocket = (path: string) => this.dial(new URL(`wss://${relayHost}${path}`), options);
    signal.throwIfAborted();
    const control = websocket("/v1/connect");
    const streams = new Set<WebSocket>();
    const close = () => {
      control.terminate();
      for (const socket of streams) socket.terminate();
    };
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      control.once("close", code => {
        signal.removeEventListener("abort", close);
        for (const socket of streams) socket.terminate();
        resolve({ code, signal: null });
      });
    });
    signal.addEventListener("abort", close, { once: true });

    try {
      await new Promise<void>((resolve, reject) => {
        let phase: "challenge" | "ready" | "online" = "challenge";
        control.on("error", reject);
        void exited.then(() => reject(new Error("自建 HTTPS 入口连接已断开")));
        control.on("message", chunk => {
          try {
            const message = JSON.parse(String(chunk));
            if (phase === "challenge" && message?.type === "challenge") {
              if (typeof message.nonce !== "string" || !tokenPattern.test(message.nonce) ||
                  typeof message.publicKey !== "string" || !publicKeyPattern.test(message.publicKey)) {
                throw new Error("自建 HTTPS 中继握手无效");
              }
              const key = createPublicKey({ key: Buffer.from(message.publicKey, "base64url"), type: "spki", format: "der" });
              const keyBits = key.asymmetricKeyDetails?.modulusLength ?? 0;
              if (key.asymmetricKeyType !== "rsa" || keyBits < 2048 || keyBits > 4096) {
                throw new Error("自建 HTTPS 中继公钥无效");
              }
              const proof = publicEncrypt({
                key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256",
              }, Buffer.from(JSON.stringify(["agentroam", "https-relay-v1", token, message.nonce]))).toString("base64url");
              phase = "ready";
              control.send(JSON.stringify({ type: "proof", proof }));
            } else if (phase === "ready" && message?.type === "ready" && message.publicUrl === publicUrl) {
              phase = "online";
              watchRelayControl(control);
              resolve();
            } else if (phase === "online" && message?.type === "stream" && /^[a-f0-9]{32}$/.test(message.id) && streams.size < 64) {
              const socket = websocket(`/v1/streams/${message.id}`);
              streams.add(socket);
              socket.once("close", () => streams.delete(socket));
              connectToLoopback(socket, Number(local.port));
            } else {
              reject(new Error("自建 HTTPS 中继握手或响应无效"));
              close();
            }
          } catch (error) {
            reject(error);
            close();
          }
        });
      });
      signal.throwIfAborted();
      return { publicUrl, exited, close: async () => { close(); await exited; } };
    } catch (error) {
      close();
      throw error;
    }
  }
}

function connectToLoopback(socket: WebSocket, port: number): void {
  const stream = createWebSocketStream(socket);
  // The remote can send immediately after the WebSocket handshake. Buffer on
  // the stream until the local service accepts the socket.
  const local = connect({ host: "127.0.0.1", port });
  stream.on("error", () => local.destroy());
  local.on("error", () => stream.destroy());
  stream.once("close", () => local.destroy());
  local.once("connect", () => stream.pipe(local).pipe(stream));
}
