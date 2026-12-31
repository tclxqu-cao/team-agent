import { fileChangeLineStats, fileChangeOperation, type MessagePresentation } from "@agent/core";

type FileIndex = NonNullable<NonNullable<MessagePresentation["executionTrace"]>["fileChanges"]>;
const MAX_INDEX_BYTES = 64 * 1024;

/** A rollout uses a path-keyed object, while app-server sends an array. */
function normalizeChanges(changes: unknown): Record<string, unknown>[] {
  if (Array.isArray(changes)) return changes;
  if (!changes || typeof changes !== "object") return [];
  return Object.entries(changes).map(([path, value]) => {
    const change = value as Record<string, unknown> | null;
    return {
      path,
      kind: change?.type,
      diff: change?.type === "update" ? change.unified_diff : change?.content,
    };
  });
}

/** Bounded summaries only. Patch bodies stay in Codex until a file is expanded. */
export class CodexTurnFileIndex {
  private readonly patches = new Map<string, FileIndex[number]>();
  private bytes = 0;
  private incomplete = false;

  record(item: Record<string, unknown>): void {
    if (this.incomplete || item.status === "failed" || item.status === "declined") return;
    if (item.status !== "completed" || typeof item.id !== "string" || !item.id) return this.invalidate();
    if (this.patches.has(item.id)) return;
    const files = normalizeChanges(item.changes);
    if (!files.length) return this.invalidate();
    const changes: FileIndex[number]["changes"] = [];
    for (const file of files) {
      const kind = file && fileChangeOperation(file);
      if (!kind || typeof file.path !== "string" || !file.path) return this.invalidate();
      const lineStats = fileChangeLineStats(file);
      changes.push({ path: file.path, kind, ...(lineStats ? { lineStats } : {}) });
    }
    const patch = { itemId: item.id, byteSize: Buffer.byteLength(JSON.stringify(files, null, 2)), changes };
    this.bytes += Buffer.byteLength(JSON.stringify(patch));
    if (this.bytes > MAX_INDEX_BYTES) return this.invalidate();
    this.patches.set(item.id, patch);
  }

  invalidate(): void {
    this.incomplete = true;
    this.patches.clear();
  }

  snapshot(): FileIndex | undefined {
    return this.incomplete ? undefined : [...this.patches.values()];
  }
}
