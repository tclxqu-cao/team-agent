import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { UpdateChecker, type DesktopEdition, type UpdatePlatform, type UpdateStatus } from "@agent/core";

const MAX_INSTALLER_BYTES = 2 * 1024 ** 3;
const DOWNLOAD_IDLE_MS = 30_000;
const DOWNLOAD_ATTEMPTS = 3;

class InvalidInstaller extends Error {}

export interface DesktopUpdateDependencies {
  version: string;
  platform: NodeJS.Platform;
  arch: string;
  edition: DesktopEdition;
  packaged: boolean;
  downloadsDirectory: string;
  activate(path: string, version: string): Promise<string>;
  fetch?: typeof fetch;
}

export class DesktopUpdateService {
  private readonly checker: UpdateChecker | null;
  private status: UpdateStatus;
  private readonly listeners = new Set<(status: UpdateStatus) => void>();
  private installPromise: Promise<UpdateStatus> | null = null;

  constructor(private readonly dependencies: DesktopUpdateDependencies) {
    const platform = dependencies.packaged ? desktopPlatform(dependencies.platform, dependencies.arch) : null;
    this.status = platform
      ? { phase: "idle", currentVersion: dependencies.version }
      : {
        phase: "unavailable", currentVersion: dependencies.version,
        message: dependencies.packaged
          ? "当前平台暂不支持应用内更新。"
          : "开发版从本地源码运行。更新源码并重新构建后即可使用新版本。",
      };
    this.checker = platform ? new UpdateChecker({
      currentVersion: dependencies.version, client: dependencies.edition, platform, fetch: dependencies.fetch, timeoutMs: 10_000,
    }) : null;
    this.checker?.subscribe((status) => {
      if (this.installPromise) return;
      if ((this.status.phase === "failed" || this.status.phase === "complete")
        && status.targetVersion === this.status.targetVersion && ["checking", "available"].includes(status.phase)) return;
      this.publish(status);
    });
  }

  schedule(): void { this.checker?.schedule(); }
  getStatus(): UpdateStatus { return structuredClone(this.status); }
  subscribe(listener: (status: UpdateStatus) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  async check(): Promise<UpdateStatus> {
    if (!this.installPromise) {
      const checked = await this.checker?.refresh({ force: true });
      if (checked?.message) return checked;
    }
    return this.getStatus();
  }

  install(): Promise<UpdateStatus> {
    if (this.installPromise) return this.installPromise;
    this.installPromise = this.download().finally(() => { this.installPromise = null; });
    return this.installPromise;
  }

  private async download(): Promise<UpdateStatus> {
    const candidate = this.checker?.getStatus();
    if (!candidate || candidate.phase !== "available" || !candidate.targetVersion || !candidate.asset?.url) {
      throw new Error("当前没有可安装的更新");
    }
    const { asset, targetVersion } = candidate;
    const url = candidate.asset.url;
    const partial = join(this.dependencies.downloadsDirectory, `${asset.fileName}.${asset.sha256}.part`);
    const publishProgress = (progress: number) => this.publish({ ...candidate, phase: "downloading", progress });
    let directory: string | undefined;
    publishProgress(0);
    try {
      await mkdir(this.dependencies.downloadsDirectory, { recursive: true });
      const request = this.dependencies.fetch ?? fetch;
      for (let attempt = 1; ; attempt += 1) {
        try {
          await downloadInstaller(request, url, partial, asset.size, publishProgress);
          break;
        } catch (error) {
          if (error instanceof InvalidInstaller || attempt === DOWNLOAD_ATTEMPTS) throw error;
        }
      }
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(partial)) hash.update(chunk);
      if (hash.digest("hex") !== asset.sha256) throw new InvalidInstaller("安装包校验失败");
      directory = await mkdtemp(join(this.dependencies.downloadsDirectory, "agentroam-update-"));
      const destination = join(directory, asset.fileName);
      await rename(partial, destination);
      this.publish({ ...candidate, phase: "installing", progress: 100 });
      const message = await this.dependencies.activate(destination, targetVersion);
      return this.publish({ ...candidate, phase: "complete", progress: 100, message });
    } catch (error) {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      const invalid = error instanceof InvalidInstaller;
      if (invalid) await rm(partial, { force: true }).catch(() => undefined);
      const remaining = invalid ? 0 : await partialSize(partial).catch(() => 0);
      const message = remaining ? "下载中断，已保留进度，点击重试继续下载。" : error instanceof Error ? error.message : "安装包下载失败";
      return this.publish({ ...candidate, phase: "failed", message });
    }
  }

  private publish(status: UpdateStatus): UpdateStatus {
    this.status = status;
    for (const listener of this.listeners) listener(this.getStatus());
    return this.getStatus();
  }
}

async function partialSize(path: string): Promise<number> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new InvalidInstaller("安装包临时文件异常");
    return info.size;
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return 0;
  }
}

async function downloadInstaller(
  request: typeof fetch, url: string, partial: string, expectedSize: number | undefined, publishProgress: (progress: number) => void,
): Promise<void> {
  let offset = await partialSize(partial);
  if (offset > MAX_INSTALLER_BYTES || (expectedSize !== undefined && (expectedSize > MAX_INSTALLER_BYTES || offset > expectedSize))) {
    throw new InvalidInstaller("安装包大小异常");
  }
  const percent = (bytes: number, total?: number) => total ? Math.min(99, Math.floor(bytes * 100 / total)) : 0;
  publishProgress(percent(offset, expectedSize));
  if (offset > 0 && offset === expectedSize) return;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const resetTimeout = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), DOWNLOAD_IDLE_MS);
  };
  resetTimeout();
  try {
    const response = await request(url, { headers: offset ? { Range: `bytes=${offset}-` } : undefined, signal: controller.signal });
    if (response.status === 416 && offset) {
      if (response.headers.get("content-range") === `bytes */${offset}` && (expectedSize === undefined || expectedSize === offset)) return;
      await rm(partial, { force: true });
      throw new Error("安装包下载范围已变化");
    }
    if (!response.body || ![200, 206].includes(response.status)) throw new Error(`安装包下载失败 (HTTP ${response.status})`);
    let total = expectedSize;
    const encoding = response.headers.get("content-encoding");
    const length = encoding && encoding !== "identity" ? 0 : Number(response.headers.get("content-length"));
    if (response.status === 206) {
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
      const rangeTotal = Number(range?.[3]);
      if (!offset || !range || Number(range[1]) !== offset || Number(range[2]) !== rangeTotal - 1 || rangeTotal <= offset
        || (total !== undefined && total !== rangeTotal) || (length && length !== rangeTotal - offset) || (encoding && encoding !== "identity")) {
        throw new InvalidInstaller("安装包续传范围异常");
      }
      total = rangeTotal;
    } else {
      offset = 0; // A server can ignore Range. A 200 response replaces the prefix.
      if (length && total !== undefined && total !== length) throw new InvalidInstaller("安装包大小异常");
      total ??= length || undefined;
    }
    if (total !== undefined && (!Number.isSafeInteger(total) || total <= 0 || total > MAX_INSTALLER_BYTES)) throw new InvalidInstaller("安装包大小异常");

    let downloaded = offset;
    let progress = percent(downloaded, total);
    publishProgress(progress);
    const source = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
    await pipeline(source, async function* (source) {
      for await (const chunk of source) {
        resetTimeout();
        downloaded += chunk.length;
        if (downloaded > (total ?? MAX_INSTALLER_BYTES)) throw new InvalidInstaller("安装包大小异常");
        const next = percent(downloaded, total);
        if (next > progress) { progress = next; publishProgress(progress); }
        yield chunk;
      }
    }, createWriteStream(partial, { flags: offset ? "a" : "w", mode: 0o700 }), { signal: controller.signal });
    if (total !== undefined && downloaded !== total) throw new Error("安装包下载不完整");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function desktopPlatform(platform: NodeJS.Platform, arch: string): UpdatePlatform | null {
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "win32" && arch === "x64") return "windows-amd64";
  return null;
}
