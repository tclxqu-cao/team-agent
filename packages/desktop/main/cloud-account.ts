import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_CLI_OUTPUT = 128 * 1024;

export interface CloudAccountStatus {
  serviceConfigured: boolean;
  loggedIn: boolean;
  tokenPresent: boolean;
  serverUrl?: string;
  accountId?: string;
  deviceId?: string;
  nodeId?: string;
  deviceName?: string;
  platform?: string;
  loggedInAt?: string;
  error?: string;
}

interface ManagedServiceConfig {
  dataDir: string;
  nodePath: string;
  cliPath: string;
  runAsNode?: boolean;
}

interface StoredCloudAccount {
  version: number;
  serverUrl: string;
  accountId: string;
  deviceId: string;
  nodeId: string;
  deviceName: string;
  platform: string;
  loggedInAt: string;
}

function isStoredCloudAccount(value: unknown): value is StoredCloudAccount {
  if (!value || typeof value !== "object") return false;
  const account = value as Partial<StoredCloudAccount>;
  return account.version === 1
    && typeof account.serverUrl === "string"
    && typeof account.accountId === "string"
    && typeof account.deviceId === "string"
    && typeof account.nodeId === "string"
    && typeof account.deviceName === "string"
    && typeof account.platform === "string"
    && typeof account.loggedInAt === "string"
    && [account.serverUrl, account.accountId, account.deviceId, account.nodeId, account.deviceName, account.platform, account.loggedInAt]
      .every(field => field.length <= 2_048);
}

interface DesktopCloudAccountOptions {
  configPath?: string;
  request?: typeof fetch;
  runCli?: (config: ManagedServiceConfig, args: string[], timeoutMs: number) => Promise<void>;
  devService?: {
    nodePath: string;
    cliPath: string;
    resolveDataDir: (selectedDataDir: string) => Promise<string | undefined>;
  };
}

export function normalizeCloudServer(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 2_048) throw new Error("服务器地址格式无效");
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("服务器地址格式无效");
  }
  const loopback = url.hostname === "127.0.0.1"
    || url.hostname === "localhost"
    || url.hostname === "localhost."
    || url.hostname === "[::1]";
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("服务器地址必须是 HTTPS 根地址，开发环境可使用本机 HTTP 地址");
  }
  return url.origin;
}

/** Desktop account operations stay in the main process. Tokens never cross IPC. */
export class DesktopCloudAccount {
  private readonly configPath: string;
  private readonly request: typeof fetch;
  private readonly runCli: DesktopCloudAccountOptions["runCli"];
  private readonly devService: DesktopCloudAccountOptions["devService"];

  constructor(
    private readonly resolveServiceDataDir: () => Promise<string>,
    options: DesktopCloudAccountOptions = {},
  ) {
    this.configPath = options.configPath ?? join(homedir(), ".agentroam", "service", "config.json");
    this.runCli = options.runCli ?? runManagedCli;
    this.request = options.request ?? fetch;
    this.devService = options.devService;
  }

  async status(): Promise<CloudAccountStatus> {
    const config = await this.readManagedService();
    await this.runCli!(config, ["account", "status", "--data-dir", config.dataDir], 20_000)
      .catch(error => { throw new Error(safeCliError(error, "读取云端账号状态失败")); });
    return this.readStatus(config, true);
  }

  async logout(): Promise<CloudAccountStatus> {
    const config = await this.readManagedService();
    await this.runCli!(config, ["account", "logout", "--data-dir", config.dataDir], 45_000)
      .catch(error => { throw new Error(safeCliError(error, "退出云端账号失败，请重试")); });
    return this.readStatus(config);
  }

  private async readManagedService(): Promise<ManagedServiceConfig> {
    const selectedDataDir = await this.resolveServiceDataDir();
    if (this.devService) {
      const dataDir = await this.devService.resolveDataDir(selectedDataDir);
      if (dataDir && isAbsolute(dataDir)) {
        const { nodePath, cliPath } = this.devService;
        await access(cliPath).catch(() => { throw new Error("开发版 AgentRoam CLI 尚未构建"); });
        return { dataDir, nodePath, cliPath, runAsNode: true };
      }
    }
    let value: Partial<ManagedServiceConfig>;
    try {
      value = JSON.parse(await readFile(this.configPath, "utf8")) as Partial<ManagedServiceConfig>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error("开发模式尚未配置 AgentRoam 后台服务，无法登录服务器。请先安装并启动后台服务");
      }
      throw new Error("后台服务配置无法读取，请重新启动 AgentRoam");
    }
    if (!value || typeof value.dataDir !== "string" || typeof value.nodePath !== "string" || typeof value.cliPath !== "string" ||
        !isAbsolute(value.dataDir) || !isAbsolute(value.nodePath) || !isAbsolute(value.cliPath)) {
      throw new Error("后台服务配置不完整，请重新安装 AgentRoam 服务");
    }
    const expectedServerDataDir = resolve(value.dataDir, "data");
    if (resolve(selectedDataDir) !== expectedServerDataDir) {
      throw new Error("当前连接的服务与已安装后台配置不一致，请重新选择服务");
    }
    return { dataDir: value.dataDir, nodePath: value.nodePath, cliPath: value.cliPath };
  }

  private async readStatus(config: ManagedServiceConfig, verifyDevice = false): Promise<CloudAccountStatus> {
    const cloudDir = join(config.dataDir, "cloud");
    const tokenPath = join(cloudDir, "device-token");
    let token = "";
    try {
      token = (await readFile(tokenPath, "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return { serviceConfigured: true, loggedIn: false, tokenPresent: false, error: "本机设备凭证无法读取" };
      }
    }

    const tokenPresent = /^[A-Za-z0-9_-]{43}$/.test(token);
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(join(cloudDir, "account.json"), "utf8")) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { serviceConfigured: true, loggedIn: false, tokenPresent };
      }
      return { serviceConfigured: true, loggedIn: false, tokenPresent, error: "本机账号配置损坏，请退出后重新登录" };
    }
    if (!isStoredCloudAccount(raw) || !raw.serverUrl || !raw.accountId || !raw.deviceId || !raw.nodeId) {
      return { serviceConfigured: true, loggedIn: false, tokenPresent, error: "本机账号配置不完整，请重新登录" };
    }
    const account = raw;
    let serverUrl: string;
    try {
      serverUrl = normalizeCloudServer(account.serverUrl);
    } catch {
      return { serviceConfigured: true, loggedIn: false, tokenPresent, error: "本机账号配置损坏，请退出后重新登录" };
    }
    const status: CloudAccountStatus = {
      serviceConfigured: true,
      loggedIn: tokenPresent,
      tokenPresent,
      serverUrl,
      accountId: account.accountId,
      deviceId: account.deviceId,
      nodeId: account.nodeId,
      deviceName: account.deviceName,
      platform: account.platform,
      loggedInAt: account.loggedInAt,
    };
    if (!verifyDevice || !tokenPresent) return status;
    const response = await this.request(new URL("/api/cloud-auth/devices/self", serverUrl), {
      headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(4000),
    }).catch(() => null);
    if (response?.status === 401 || response?.status === 403) {
      return { ...status, loggedIn: false, error: "这台电脑的服务器授权已失效，请重新登录。" };
    }
    return status;
  }
}

async function runManagedCli(config: ManagedServiceConfig, args: string[], timeoutMs: number): Promise<void> {
  await execFileAsync(config.nodePath, [config.cliPath, ...args], {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: MAX_CLI_OUTPUT,
    env: sanitizedEnvironment(config.runAsNode),
  });
}

function sanitizedEnvironment(runAsNode = false): NodeJS.ProcessEnv {
  const environment = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;
  if (runAsNode) environment.ELECTRON_RUN_AS_NODE = "1";
  delete environment.AGENTROAM_CLOUD_TOKEN;
  delete environment.AGENTROAM_DEVICE_TOKEN;
  return environment;
}

function safeCliError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : "";
  if (/timed out|timeout/i.test(message)) return "操作等待超时，请重新尝试";
  if (/ENOENT/.test(message)) return "本机 AgentRoam CLI 已丢失，请重新安装服务";
  return fallback;
}
