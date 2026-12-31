import type { AgentRuntimeAdapter, UnifiedSessionDetail, UnifiedSessionSummary } from "../../types.js";
import { RuntimeSessionError } from "../../types.js";
import type { CodexRolloutActivity } from "../history/codex-rollout-activity.js";
import {
  CodexSessionDiskCatalog,
  type CodexDiskSessionCatalogEntry,
} from "./codex-session-disk-catalog.js";
import { isCompressedCodexRollout, readCompressedCodexDialog } from "../history/codex-rollout-file.js";

function sessionReadFailureReason(entry: CodexDiskSessionCatalogEntry, error: unknown): string {
  if (error instanceof RuntimeSessionError && error.code === "NATIVE_PROTOCOL_ERROR"
    && /^(?:invalid paginated history lineage for \S+: missing source rollout|no rollout found for thread id \S+)$/.test(error.message)) {
    return "Codex 会话缺少原始历史文件。恢复该文件后才能读取会话。";
  }
  return entry.producerVersion
    ? `该会话由 Codex ${entry.producerVersion} 创建，当前 Codex ${entry.compatibility.readerVersion} 无法读取`
    : `当前 Codex ${entry.compatibility.readerVersion} 无法读取该会话的历史格式`;
}

export class CodexSessionCompatibilityService {
  private primaryNativeSessionIds = new Set<string>();
  private readonly legacyHistorySessions = new Set<string>();
  private readonly pendingProbes = new Map<string, CodexDiskSessionCatalogEntry>();
  private probing = false;
  private disposed = false;

  constructor(
    private readonly primaryHistory: Pick<AgentRuntimeAdapter, "getSession">,
    private readonly catalog: CodexSessionDiskCatalog,
    private readonly onCompatibilityChanged: () => void = () => undefined,
  ) {
    this.catalog.setOnCheckingEntry((entry) => this.enqueueProbe(entry));
  }

  start(): void {
    this.catalog.start();
  }

  supplement(
    primary: readonly UnifiedSessionSummary[],
    rolloutActivities?: ReadonlyMap<string, CodexRolloutActivity>,
  ): UnifiedSessionSummary[] {
    const discoveredIds = new Set(primary.map(session => session.nativeSessionId));
    for (const id of discoveredIds) this.primaryNativeSessionIds.add(id);
    const local = this.catalog.summaries(rolloutActivities);
    const readOnlyIds = new Set(local.filter(session => session.readOnly).map(session => session.nativeSessionId));
    const supplemental = local.filter(session => readOnlyIds.has(session.nativeSessionId)
      ? !discoveredIds.has(session.nativeSessionId)
      : !this.primaryNativeSessionIds.has(session.nativeSessionId));
    // App-server can list old metadata without returning any turns. Keep the
    // native title and routing metadata, and expose the local transcript read-only.
    const summaries = primary.map(session => readOnlyIds.has(session.nativeSessionId)
      ? { ...session, readOnly: true, canResume: false, canDelete: false }
      : session);
    return [...summaries, ...supplemental];
  }

  registerPrimary(nativeSessionId: string): void {
    this.primaryNativeSessionIds.add(nativeSessionId);
  }

  isSupplemental(nativeSessionId: string): boolean {
    return !this.primaryNativeSessionIds.has(nativeSessionId)
      && this.catalog.findByNativeSessionId(nativeSessionId) !== undefined;
  }

  compressedSummary(nativeSessionId: string): UnifiedSessionSummary | undefined {
    const entry = this.catalog.findByNativeSessionId(nativeSessionId);
    if (entry?.probeable && isCompressedCodexRollout(entry.canonicalPath)) return this.catalog.summary(entry);
  }

  /** Disk discovery alone does not imply a legacy transcript. Keep the same
   * ordinal space once a window was served while verification was pending. */
  requiresLegacyHistory(nativeSessionId: string): boolean {
    if (this.compressedSummary(nativeSessionId)) return true;
    if (this.legacyHistorySessions.has(nativeSessionId)) return true;
    if (this.primaryNativeSessionIds.has(nativeSessionId)) return false;
    const entry = this.catalog.findByNativeSessionId(nativeSessionId);
    if (!entry || (entry.probeable && entry.compatibility.status === "direct")) return false;
    this.legacyHistorySessions.add(nativeSessionId);
    return true;
  }

  async readSupplemental(nativeSessionId: string): Promise<UnifiedSessionDetail> {
    const entry = this.catalog.findByNativeSessionId(nativeSessionId);
    if (entry?.probeable && isCompressedCodexRollout(entry.canonicalPath)) {
      try {
        return { ...this.catalog.summary(entry), messages: await readCompressedCodexDialog(entry.canonicalPath), events: [] };
      } catch {
        throw new RuntimeSessionError("无法读取压缩的 Codex 会话历史", "CODEX_SESSION_VERSION_INCOMPATIBLE");
      }
    }
    if (!entry || this.primaryNativeSessionIds.has(nativeSessionId)) {
      throw new RuntimeSessionError("Codex session is not a supplemental catalog entry", "SESSION_NOT_FOUND");
    }
    if (!entry.probeable) {
      throw this.incompatibleError(entry, entry.compatibility.reason ?? "无法恢复可验证的 Codex 会话 ID");
    }
    try {
      const detail = await this.primaryHistory.getSession(nativeSessionId);
      this.catalog.updateCompatibility(nativeSessionId, {
        status: "direct",
        readerVersion: entry.compatibility.readerVersion,
        ...(entry.producerVersion ? { producerVersion: entry.producerVersion } : {}),
        ...(entry.formatKey ? { formatKey: entry.formatKey } : {}),
      });
      return detail;
    } catch (error) {
      if (error instanceof RuntimeSessionError && error.code === "RUNTIME_UNAVAILABLE") {
        const reason = `Codex ${entry.compatibility.readerVersion} 当前不可用，无法验证该会话`;
        this.catalog.updateCompatibility(nativeSessionId, {
          status: "incompatible",
          readerVersion: entry.compatibility.readerVersion,
          ...(entry.producerVersion ? { producerVersion: entry.producerVersion } : {}),
          ...(entry.formatKey ? { formatKey: entry.formatKey } : {}),
          reasonCode: "CODEX_SESSION_RUNTIME_UNAVAILABLE",
          reason,
        });
        throw new RuntimeSessionError(reason, "CODEX_SESSION_VERSION_INCOMPATIBLE");
      }
      const reason = sessionReadFailureReason(entry, error);
      this.catalog.updateCompatibility(nativeSessionId, {
        status: "incompatible",
        readerVersion: entry.compatibility.readerVersion,
        ...(entry.producerVersion ? { producerVersion: entry.producerVersion } : {}),
        ...(entry.formatKey ? { formatKey: entry.formatKey } : {}),
        reasonCode: "CODEX_SESSION_DIRECT_READ_FAILED",
        reason,
      });
      throw new RuntimeSessionError(reason, "CODEX_SESSION_VERSION_INCOMPATIBLE");
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pendingProbes.clear();
    this.catalog.setOnCheckingEntry(undefined);
    this.catalog.dispose();
  }

  private enqueueProbe(entry: CodexDiskSessionCatalogEntry): void {
    if (this.disposed) return;
    this.pendingProbes.set(entry.nativeSessionId, entry);
    void this.drainProbes();
  }

  private async drainProbes(): Promise<void> {
    if (this.probing || this.disposed) return;
    this.probing = true;
    try {
      while (!this.disposed && this.pendingProbes.size > 0) {
        const next = this.pendingProbes.entries().next().value as [string, CodexDiskSessionCatalogEntry] | undefined;
        if (!next) break;
        const [nativeSessionId, entry] = next;
        this.pendingProbes.delete(nativeSessionId);
        await this.probeEntry(entry);
      }
    } finally {
      this.probing = false;
    }
  }

  private async probeEntry(entry: CodexDiskSessionCatalogEntry): Promise<void> {
    try {
      await this.primaryHistory.getSession(entry.nativeSessionId);
      if (!this.isCurrentEntry(entry)) return;
      this.catalog.updateCompatibility(entry.nativeSessionId, {
        status: "direct",
        readerVersion: entry.compatibility.readerVersion,
        ...(entry.producerVersion ? { producerVersion: entry.producerVersion } : {}),
        ...(entry.formatKey ? { formatKey: entry.formatKey } : {}),
      });
      this.onCompatibilityChanged();
    } catch (error) {
      if (
        error instanceof RuntimeSessionError
        && (error.code === "RUNTIME_UNAVAILABLE" || error.code === "SESSION_NOT_FOUND")
      ) return;
      if (!this.isCurrentEntry(entry)) return;
      const reason = sessionReadFailureReason(entry, error);
      this.catalog.updateCompatibility(entry.nativeSessionId, {
        status: "incompatible",
        readerVersion: entry.compatibility.readerVersion,
        ...(entry.producerVersion ? { producerVersion: entry.producerVersion } : {}),
        ...(entry.formatKey ? { formatKey: entry.formatKey } : {}),
        reasonCode: "CODEX_SESSION_DIRECT_READ_FAILED",
        reason,
      });
      this.onCompatibilityChanged();
    }
  }

  private isCurrentEntry(entry: CodexDiskSessionCatalogEntry): boolean {
    const current = this.catalog.findByNativeSessionId(entry.nativeSessionId);
    return current?.canonicalPath === entry.canonicalPath
      && current.size === entry.size
      && current.mtimeNs === entry.mtimeNs
      && current.compatibility.status === "checking";
  }

  private incompatibleError(
    entry: CodexDiskSessionCatalogEntry,
    reason: string,
  ): RuntimeSessionError {
    this.catalog.updateCompatibility(entry.nativeSessionId, {
      ...entry.compatibility,
      status: "incompatible",
      reasonCode: entry.compatibility.reasonCode ?? "CODEX_SESSION_SCHEMA_UNKNOWN",
      reason,
    });
    return new RuntimeSessionError(reason, "CODEX_SESSION_VERSION_INCOMPATIBLE");
  }
}
