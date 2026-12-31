import { createHash } from "node:crypto";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { createReadStream, watch, type FSWatcher } from "node:fs";
import { createInterface } from "node:readline";
import { availableParallelism } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { encodeUnifiedSessionId } from "../../session/session-id.js";
import type { SessionCompatibility, UnifiedSessionSummary } from "../../types.js";
import type { CodexRolloutActivity } from "../history/codex-rollout-activity.js";
import { isCodexRolloutFile, isCompressedCodexRollout, openCodexRollout } from "../history/codex-rollout-file.js";

export const CODEX_CATALOG_SCHEMA_VERSION = 1;
export const CODEX_COMPATIBILITY_REGISTRY_VERSION = 1;
export const CODEX_METADATA_LIMIT_BYTES = 256 * 1024;
export const CODEX_CATALOG_WATCH_DEBOUNCE_MS = 500;
export const CODEX_CATALOG_REPAIR_INTERVAL_MS = 60_000;
export const CODEX_CATALOG_BREAKER_MS = 5 * 60_000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROLLOUT_ID_PATTERN = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:\.\d+)?-([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i;

export interface CodexDiskSessionCatalogEntry {
  canonicalPath: string;
  size: number;
  mtimeNs: string;
  nativeSessionId: string;
  probeable: boolean;
  producerVersion?: string;
  cwd: string;
  created: string;
  updated: string;
  parentSessionId?: string;
  formatKey?: string;
  compatibility: SessionCompatibility;
}

export interface CodexSessionCatalogRepository {
  load(options: {
    schemaVersion: number;
    registryVersion: number;
    readerVersion: string;
  }): CodexDiskSessionCatalogEntry[];
  replace(entries: readonly CodexDiskSessionCatalogEntry[], options: {
    schemaVersion: number;
    registryVersion: number;
    readerVersion: string;
  }): void;
  updateCompatibility(
    canonicalPath: string,
    size: number,
    mtimeNs: string,
    compatibility: SessionCompatibility,
  ): void;
}

export interface CodexSessionCatalogFileSystem {
  listFiles(root: string): Promise<string[]>;
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<{ isFile(): boolean; size: number; mtimeNs: string }>;
  readMetadata(path: string, maxBytes: number): Promise<{ text: string; bytesRead: number; complete: boolean }>;
  watch(root: string, onChange: () => void): FSWatcher | null;
}

export interface CodexCatalogScanMetrics {
  durationMs: number;
  filesVisited: number;
  changedFiles: number;
  metadataBytesRead: number;
  cacheHits: number;
  breakerOpen: boolean;
}

export interface CodexSessionDiskCatalogOptions {
  sessionRoot: string;
  readerVersion: string;
  repository: CodexSessionCatalogRepository;
  fileSystem?: CodexSessionCatalogFileSystem;
  now?: () => number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  setRepeatingTimer?: typeof setInterval;
  clearRepeatingTimer?: typeof clearInterval;
  concurrency?: number;
}

export class CodexSessionDiskCatalog {
  private entries: CodexDiskSessionCatalogEntry[];
  private watcher: FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private repairTimer: ReturnType<typeof setInterval> | null = null;
  private scanPromise: Promise<CodexCatalogScanMetrics> | null = null;
  private consecutiveBudgetBreaches = 0;
  private breakerUntil = 0;
  private disposed = false;
  private hasCompletedScan = false;
  private readonly fileSystem: CodexSessionCatalogFileSystem;
  private readonly now: () => number;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private readonly setRepeatingTimer: typeof setInterval;
  private readonly clearRepeatingTimer: typeof clearInterval;
  private readonly concurrency: number;
  private onCheckingEntry?: (entry: CodexDiskSessionCatalogEntry) => void;
  private titles = new Map<string, string>();
  private titleIndexVersion: string | null = null;

  constructor(private readonly options: CodexSessionDiskCatalogOptions) {
    this.fileSystem = options.fileSystem ?? nodeCatalogFileSystem;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? setTimeout;
    this.clearTimer = options.clearTimer ?? clearTimeout;
    this.setRepeatingTimer = options.setRepeatingTimer ?? setInterval;
    this.clearRepeatingTimer = options.clearRepeatingTimer ?? clearInterval;
    this.concurrency = Math.max(1, Math.min(
      options.concurrency ?? availableParallelism(),
      availableParallelism(),
      8,
    ));
    this.entries = options.repository.load(this.cacheIdentity());
  }

  snapshot(): readonly CodexDiskSessionCatalogEntry[] {
    return this.entries;
  }

  summaries(rolloutActivities?: ReadonlyMap<string, CodexRolloutActivity>): UnifiedSessionSummary[] {
    return this.entries.map((entry) => this.summary(entry, rolloutActivities?.get(entry.canonicalPath)));
  }

  summary(entry: CodexDiskSessionCatalogEntry, activity?: CodexRolloutActivity): UnifiedSessionSummary {
    return {
      ...catalogEntryToSummary(entry, activity),
      ...(this.titles.has(entry.nativeSessionId) ? { title: this.titles.get(entry.nativeSessionId)! } : {}),
    };
  }

  findByNativeSessionId(nativeSessionId: string): CodexDiskSessionCatalogEntry | undefined {
    return this.entries.find((entry) => entry.nativeSessionId === nativeSessionId);
  }

  setOnCheckingEntry(callback?: (entry: CodexDiskSessionCatalogEntry) => void): void {
    this.onCheckingEntry = callback;
  }

  start(): void {
    if (this.disposed || this.repairTimer) return;
    void this.scheduleReconciliation();
    this.fileSystem.realpath(this.options.sessionRoot).then((root) => {
      if (this.disposed) return;
      this.watcher = this.fileSystem.watch(root, () => this.scheduleDebouncedReconciliation());
    }).catch(() => undefined);
    this.repairTimer = this.setRepeatingTimer(() => {
      void this.scheduleReconciliation();
    }, CODEX_CATALOG_REPAIR_INTERVAL_MS);
    this.repairTimer.unref?.();
  }

  scheduleReconciliation(manual = false): Promise<CodexCatalogScanMetrics> {
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = this.reconcile(manual).finally(() => {
      this.scanPromise = null;
    });
    return this.scanPromise;
  }

  async reconcile(manual = false): Promise<CodexCatalogScanMetrics> {
    const startedAt = this.now();
    if (!this.disposed) await this.refreshTitles();
    if (this.disposed || (!manual && this.breakerUntil > startedAt)) {
      return emptyMetrics(this.breakerUntil > startedAt);
    }

    let root: string;
    let files: string[];
    try {
      root = await this.fileSystem.realpath(this.options.sessionRoot);
      files = await this.fileSystem.listFiles(root);
    } catch {
      return emptyMetrics(false);
    }

    const cached = new Map(this.entries.map((entry) => [entry.canonicalPath, entry]));
    const next = new Array<CodexDiskSessionCatalogEntry | null>(files.length).fill(null);
    let nextIndex = 0;
    let changedFiles = 0;
    let metadataBytesRead = 0;
    let cacheHits = 0;

    const worker = async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= files.length) return;
        const candidate = files[index];
        try {
          const canonicalPath = await this.fileSystem.realpath(candidate);
          if (!isPathBelow(root, canonicalPath)) continue;
          const fileStat = await this.fileSystem.stat(canonicalPath);
          if (!fileStat.isFile()) continue;
          const previous = cached.get(canonicalPath);
          if (previous && previous.size === fileStat.size && previous.mtimeNs === fileStat.mtimeNs) {
            next[index] = previous;
            cacheHits += 1;
            continue;
          }
          changedFiles += 1;
          const metadata = await this.fileSystem.readMetadata(canonicalPath, CODEX_METADATA_LIMIT_BYTES);
          metadataBytesRead += metadata.bytesRead;
          const parsed = parseCatalogEntry(canonicalPath, fileStat, metadata, this.options.readerVersion);
          next[index] = previous && sameCompatibilityIdentity(previous, parsed)
            ? { ...parsed, compatibility: previous.compatibility }
            : parsed;
        } catch {
          // Each rollout is isolated. A disappearing or unreadable file cannot abort the catalog.
        }
        if ((index + 1) % 32 === 0) await new Promise<void>((resolveYield) => setImmediate(resolveYield));
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, Math.max(1, files.length)) }, worker));

    const bySession = new Map<string, CodexDiskSessionCatalogEntry>();
    for (const entry of next) {
      if (!entry) continue;
      const prior = bySession.get(entry.nativeSessionId);
      const compressed = isCompressedCodexRollout(entry.canonicalPath);
      const priorCompressed = prior && isCompressedCodexRollout(prior.canonicalPath);
      if (!prior || (compressed === priorCompressed ? entry.updated > prior.updated : !compressed)) {
        bySession.set(entry.nativeSessionId, entry);
      }
    }
    const nextEntries = [...bySession.values()]
      .sort((left, right) => right.updated.localeCompare(left.updated) || left.nativeSessionId.localeCompare(right.nativeSessionId));
    const membershipChanged = nextEntries.length !== this.entries.length
      || nextEntries.some((entry, index) => entry.canonicalPath !== this.entries[index]?.canonicalPath);
    const notifyCheckingEntries = this.hasCompletedScan
      ? nextEntries.filter((entry) => {
          const previous = cached.get(entry.canonicalPath);
          return entry.probeable
            && !isCompressedCodexRollout(entry.canonicalPath)
            && entry.compatibility.status === "checking"
            && (!previous || previous.size !== entry.size || previous.mtimeNs !== entry.mtimeNs);
        })
      : [];
    this.entries = nextEntries;
    if (changedFiles > 0 || membershipChanged) {
      this.options.repository.replace(this.entries, this.cacheIdentity());
    }
    for (const entry of notifyCheckingEntries) this.onCheckingEntry?.(entry);
    const durationMs = Math.max(0, this.now() - startedAt);
    const budgetMs = this.hasCompletedScan ? 200 : 1_000;
    this.hasCompletedScan = true;
    if (durationMs > budgetMs) this.consecutiveBudgetBreaches += 1;
    else this.consecutiveBudgetBreaches = 0;
    if (this.consecutiveBudgetBreaches >= 3) {
      this.breakerUntil = this.now() + CODEX_CATALOG_BREAKER_MS;
      this.consecutiveBudgetBreaches = 0;
    }
    return {
      durationMs,
      filesVisited: files.length,
      changedFiles,
      metadataBytesRead,
      cacheHits,
      breakerOpen: this.breakerUntil > this.now(),
    };
  }

  private async refreshTitles(): Promise<void> {
    const indexPath = join(dirname(this.options.sessionRoot), "session_index.jsonl");
    try {
      const info = await stat(indexPath, { bigint: true });
      const version = `${info.ino}:${info.size}:${info.mtimeNs}`;
      if (version === this.titleIndexVersion) return;
      const titles = new Map<string, { title: string; updated: string }>();
      const lines = createInterface({ input: createReadStream(indexPath), crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          try {
            const value = JSON.parse(line);
            if (typeof value.id !== "string" || typeof value.thread_name !== "string" || !value.thread_name.trim()) continue;
            const updated = typeof value.updated_at === "string" ? value.updated_at : "";
            if ((titles.get(value.id)?.updated ?? "") > updated) continue;
            titles.set(value.id, { title: value.thread_name.trim(), updated });
          } catch {}
        }
      } finally { lines.close(); }
      this.titles = new Map([...titles].map(([id, value]) => [id, value.title]));
      this.titleIndexVersion = version;
    } catch {
      // Keep the last readable titles during an index rewrite or temporary I/O error.
    }
  }

  updateCompatibility(nativeSessionId: string, compatibility: SessionCompatibility): void {
    const index = this.entries.findIndex((entry) => entry.nativeSessionId === nativeSessionId);
    if (index < 0) return;
    const current = this.entries[index];
    const updated = { ...current, compatibility };
    this.entries = this.entries.map((entry, entryIndex) => entryIndex === index ? updated : entry);
    this.options.repository.updateCompatibility(
      current.canonicalPath,
      current.size,
      current.mtimeNs,
      compatibility,
    );
  }

  dispose(): void {
    this.disposed = true;
    this.watcher?.close();
    this.watcher = null;
    if (this.debounceTimer) this.clearTimer(this.debounceTimer);
    if (this.repairTimer) this.clearRepeatingTimer(this.repairTimer);
    this.debounceTimer = null;
    this.repairTimer = null;
  }

  private cacheIdentity() {
    return {
      schemaVersion: CODEX_CATALOG_SCHEMA_VERSION,
      registryVersion: CODEX_COMPATIBILITY_REGISTRY_VERSION,
      readerVersion: this.options.readerVersion,
    };
  }

  private scheduleDebouncedReconciliation(): void {
    if (this.debounceTimer) this.clearTimer(this.debounceTimer);
    this.debounceTimer = this.setTimer(() => {
      this.debounceTimer = null;
      void this.scheduleReconciliation();
    }, CODEX_CATALOG_WATCH_DEBOUNCE_MS);
    this.debounceTimer.unref?.();
  }
}

export function catalogEntryToSummary(
  entry: CodexDiskSessionCatalogEntry,
  activity?: CodexRolloutActivity,
): UnifiedSessionSummary {
  const day = entry.created.slice(0, 10);
  const compressed = isCompressedCodexRollout(entry.canonicalPath);
  return {
    id: encodeUnifiedSessionId("codex", entry.nativeSessionId),
    agentType: "codex",
    nativeSessionId: entry.nativeSessionId,
    title: `Codex 会话 ${day}`,
    cwd: entry.cwd,
    ...(entry.parentSessionId ? { parentSessionId: entry.parentSessionId } : {}),
    created: entry.created,
    updated: entry.updated,
    status: activity === "running" ? "running" : "idle",
    occupancy: "available",
    sourceLabel: entry.producerVersion ? `Codex ${entry.producerVersion}` : "Codex",
    canResume: !compressed && entry.compatibility.status === "direct",
    canDelete: !compressed,
    ...(compressed && entry.probeable && entry.compatibility.status !== "incompatible"
      ? { readOnly: true }
      : { compatibility: entry.compatibility }),
  };
}

function sameCompatibilityIdentity(
  previous: CodexDiskSessionCatalogEntry,
  next: CodexDiskSessionCatalogEntry,
): boolean {
  return previous.nativeSessionId === next.nativeSessionId
    && previous.producerVersion === next.producerVersion
    && previous.formatKey === next.formatKey
    && previous.probeable === next.probeable;
}

export function parseCatalogEntry(
  canonicalPath: string,
  fileStat: { size: number; mtimeNs: string },
  metadata: { text: string; bytesRead: number; complete: boolean },
  readerVersion: string,
): CodexDiskSessionCatalogEntry {
  const fallbackId = rolloutIdFromPath(canonicalPath);
  const diagnosticId = `catalog:${createHash("sha256").update(canonicalPath).digest("base64url").slice(0, 24)}`;
  const updated = timestampFromMtimeNs(fileStat.mtimeNs);
  let parsed: { type?: unknown; payload?: Record<string, unknown> } | null = null;
  try {
    parsed = JSON.parse(metadata.text) as { type?: unknown; payload?: Record<string, unknown> };
  } catch {
    parsed = null;
  }
  const payload = parsed?.type === "session_meta" && parsed.payload && typeof parsed.payload === "object"
    ? parsed.payload
    : null;
  const metadataId = typeof payload?.id === "string" && UUID_PATTERN.test(payload.id) ? payload.id : undefined;
  const nativeSessionId = metadataId ?? fallbackId ?? diagnosticId;
  const producerVersion = stringValue(payload?.cli_version);
  const created = validTimestamp(stringValue(payload?.timestamp)) ?? updated;
  const cwd = stringValue(payload?.cwd) ?? "";
  const parentSessionId = stringValue(payload?.parent_thread_id) ?? stringValue(payload?.parent_id);
  const formatKey = payload ? fingerprintSessionMeta(payload) : undefined;
  const reason = !metadata.complete
    ? `会话元数据超过 ${CODEX_METADATA_LIMIT_BYTES / 1024} KiB 安全上限`
    : payload
      ? undefined
      : "无法识别会话元数据格式";
  const compatibility: SessionCompatibility = reason || !metadataId && !fallbackId
    ? {
        status: "incompatible",
        readerVersion,
        ...(producerVersion ? { producerVersion } : {}),
        ...(formatKey ? { formatKey } : {}),
        reasonCode: "CODEX_SESSION_SCHEMA_UNKNOWN",
        reason: reason ?? "无法恢复可验证的 Codex 会话 ID",
      }
    : {
        status: "checking",
        readerVersion,
        ...(producerVersion ? { producerVersion } : {}),
        ...(formatKey ? { formatKey } : {}),
      };
  return {
    canonicalPath,
    size: fileStat.size,
    mtimeNs: fileStat.mtimeNs,
    nativeSessionId,
    probeable: Boolean(metadataId || fallbackId),
    ...(producerVersion ? { producerVersion } : {}),
    cwd,
    created,
    updated,
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(formatKey ? { formatKey } : {}),
    compatibility,
  };
}

export const nodeCatalogFileSystem: CodexSessionCatalogFileSystem = {
  async listFiles(root) {
    const files: string[] = [];
    const pending = [root];
    while (pending.length > 0) {
      const directory = pending.pop()!;
      const entries = await readdir(directory, { withFileTypes: true });
      const fileNames = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
      for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) pending.push(path);
        else if (entry.isFile() && isCodexRolloutFile(entry.name)
          && (!isCompressedCodexRollout(entry.name) || !fileNames.has(entry.name.slice(0, -4)))) files.push(path);
      }
      if (pending.length % 32 === 0) await new Promise<void>((resolveYield) => setImmediate(resolveYield));
    }
    return files;
  },
  realpath,
  async stat(path) {
    const value = await stat(path, { bigint: true });
    return {
      isFile: () => value.isFile(),
      size: Number(value.size),
      mtimeNs: value.mtimeNs.toString(),
    };
  },
  async readMetadata(path, maxBytes) {
    if (isCompressedCodexRollout(path)) {
      const parts: Buffer[] = [];
      let bytesRead = 0;
      for await (const chunk of openCodexRollout(path)) {
        const bytes: Buffer = chunk;
        const head = bytes.subarray(0, maxBytes - bytesRead);
        const newline = head.indexOf(10);
        bytesRead += head.length;
        parts.push(newline < 0 ? head : head.subarray(0, newline));
        if (newline >= 0 || bytesRead >= maxBytes) {
          return { text: Buffer.concat(parts).toString("utf8"), bytesRead, complete: newline >= 0 };
        }
      }
      return { text: Buffer.concat(parts).toString("utf8"), bytesRead, complete: true };
    }
    const handle = await open(path, "r");
    const chunks: Buffer[] = [];
    let bytesRead = 0;
    let complete = false;
    try {
      while (bytesRead < maxBytes) {
        const chunk = Buffer.allocUnsafe(Math.min(16 * 1024, maxBytes - bytesRead));
        const read = await handle.read(chunk, 0, chunk.length, bytesRead);
        if (read.bytesRead === 0) {
          complete = true;
          break;
        }
        bytesRead += read.bytesRead;
        const used = chunk.subarray(0, read.bytesRead);
        const newline = used.indexOf(0x0a);
        chunks.push(newline >= 0 ? used.subarray(0, newline) : used);
        if (newline >= 0) {
          complete = true;
          break;
        }
      }
      return { text: Buffer.concat(chunks).toString("utf8"), bytesRead, complete };
    } finally {
      await handle.close();
    }
  },
  watch(root, onChange) {
    try {
      return watch(root, { recursive: true }, onChange);
    } catch {
      return null;
    }
  },
};

function rolloutIdFromPath(path: string): string | undefined {
  const filename = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  return ROLLOUT_ID_PATTERN.exec(filename)?.[1];
}

function fingerprintSessionMeta(payload: Record<string, unknown>): string {
  const shape = Object.keys(payload).sort().map((key) => {
    const value = payload[key];
    if (Array.isArray(value)) return `${key}:array`;
    if (value && typeof value === "object") return `${key}:{${Object.keys(value as object).sort().join(",")}}`;
    return `${key}:${typeof value}`;
  }).join("|");
  return `meta-v1:${createHash("sha256").update(shape).digest("base64url").slice(0, 16)}`;
}

function timestampFromMtimeNs(mtimeNs: string): string {
  const milliseconds = Number(BigInt(mtimeNs) / 1_000_000n);
  return new Date(milliseconds).toISOString();
}

function validTimestamp(value?: string): string | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function isPathBelow(root: string, candidate: string): boolean {
  const fromRoot = relative(resolve(root), resolve(candidate));
  return fromRoot !== ""
    && fromRoot !== ".."
    && !fromRoot.startsWith(`..${sep}`)
    && !isAbsolute(fromRoot);
}

function emptyMetrics(breakerOpen: boolean): CodexCatalogScanMetrics {
  return {
    durationMs: 0,
    filesVisited: 0,
    changedFiles: 0,
    metadataBytesRead: 0,
    cacheHits: 0,
    breakerOpen,
  };
}
