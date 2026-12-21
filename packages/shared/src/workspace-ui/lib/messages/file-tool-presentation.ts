import { isFileLineStats, summarizeFileChanges, patchChanges, textLines, type FileChangeSummary } from "@agent/core/browser";

export { patchChanges, textPatchChanges, editLineStats, multiEditLineStats } from "@agent/core/browser";

export function patchSummary(args: Record<string, unknown>, result?: string): FileChangeSummary | null {
  const summary = args.fileChangeSummary as FileChangeSummary | undefined;
  if (summary && ["add", "update", "delete"].includes(summary.operation)
    && Number.isSafeInteger(summary.fileCount) && summary.fileCount > 0
    && (summary.lineStats === null || isFileLineStats(summary.lineStats))) return summary;
  return summarizeFileChanges(patchChanges(args, result));
}

export function patchActivityLabel(summary: FileChangeSummary | null): string {
  return summary?.operation === "add" ? "写入" : summary?.operation === "delete" ? "删除" : "编辑";
}

export function writeLineCount(args: Record<string, unknown>): number | null {
  return !args.__truncated && typeof args.content === "string" ? textLines(args.content).length : null;
}
