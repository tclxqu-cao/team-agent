import type { ToolCall } from "../model/entities.js";
import { fileChangeLineStats, fileChangeOperation, textLineStats, type FileLineStats, type ToolFileChange } from "./file-change-summary.js";

export function patchChanges(args: Record<string, unknown>, result?: string): Record<string, unknown>[] {
  const changes = Array.isArray(args.changes)
    ? args.changes.filter((change): change is Record<string, unknown> => Boolean(change) && typeof change === "object")
    : [];
  // Older runtime hosts omitted diff text before compact line counts existed.
  if (result && (!changes.length || (args.__truncated && !args.fileChangeSummary))) {
    try {
      const parsed: unknown = JSON.parse(result);
      if (Array.isArray(parsed)) return parsed.filter((change) => Boolean(change) && typeof change === "object");
    } catch { /* A failed tool can return plain text instead of file changes. */ }
  }
  return changes;
}

/** File identities from unified and apply_patch text, including older runtime tool payloads. */
export function textPatchChanges(patch: string): Record<string, unknown>[] {
  const sections = /^(?:--- ([^\n]+)\r?\n\+\+\+ ([^\n]+)|\*\*\* (Add|Update|Delete) File: ([^\n]+))$/gm;
  const headers = [...patch.matchAll(sections)];
  return headers.map((header, index) => {
    // Unified paths can carry a Git prefix and a tab-separated timestamp.
    // The explicit "*** Update File:" format already contains the literal path.
    const before = header[1]?.split("\t", 1)[0].trim();
    const after = header[2]?.split("\t", 1)[0].trim();
    const kind = header[3] ? header[3].toLowerCase() : before === "/dev/null" ? "add"
      : after === "/dev/null" ? "delete" : "update";
    const path = header[4]?.trim() ?? (kind === "delete" ? before.replace(/^a\//, "") : after.replace(/^b\//, ""));
    const diff = patch.slice(header.index, headers[index + 1]?.index).trimEnd().replace(/\n\*\*\* End Patch$/, "");
    return { path, kind, diff };
  });
}

export function editLineStats(args: Record<string, unknown>): FileLineStats | null {
  if (args.__truncated || args.replace_all === true) return null;
  if (typeof args.old_string !== "string" || typeof args.new_string !== "string") return null;
  return textLineStats(args.old_string, args.new_string);
}

export function multiEditLineStats(args: Record<string, unknown>): FileLineStats | null {
  if (args.__truncated || !Array.isArray(args.edits) || !args.edits.length) return null;
  const stats = args.edits.map((edit) => edit && typeof edit === "object" ? editLineStats(edit) : null);
  return stats.every((entry) => entry !== null)
    ? stats.reduce<FileLineStats>((total, entry) => ({ added: total.added + entry!.added, removed: total.removed + entry!.removed }), { added: 0, removed: 0 })
    : null;
}

const writes = new Set(["write", "write_file", "writefile", "create_file", "createfile", "write_to_file"]);
const edits = new Set(["edit", "multiedit", "str_replace", "notebookedit", "edit_file", "editfile",
  "replace_string_in_file", "insert_edit_into_file", "replace_file_content", "multi_replace_file_content"]);

/** Only explicit file tools qualify. A path in an arbitrary tool's input is not a write. */
export function fileToolKind(call: ToolCall) {
  if (typeof call?.name !== "string" || !call.arguments || typeof call.arguments !== "object") return undefined;
  const name = call.name.toLowerCase();
  if (name === "patch" || name === "apply_patch" || name === "applypatch") return "patch";
  if (writes.has(name)) return "write";
  if (edits.has(name)) return "edit";
  if (name === "delete_file" || name === "deletefile") return "delete";
  if (name === "create" && typeof call.arguments.file_text === "string") return "write";
  return undefined;
}

export function fileToolPath(args: Record<string, unknown>) {
  return args.file_path ?? args.filePath ?? args.filepath ?? args.path ?? args.notebook_path ?? args.TargetFile;
}

export function fileToolEdit(args: Record<string, unknown>) {
  return { ...args, file_path: fileToolPath(args), old_string: args.old_string ?? args.oldString ?? args.old_str ?? args.TargetContent,
    new_string: args.new_string ?? args.newString ?? args.new_str ?? args.ReplacementContent };
}

/** Call only for successful results. Keep the optional inline diff out of cached summaries. */
export function fileToolChanges(call: ToolCall, result?: string, resolvePath?: (path: string) => string | null): (ToolFileChange & { diff?: string })[] {
  const kind = fileToolKind(call);
  if (!kind) return [];
  const args = call.arguments;
  if (kind === "patch") {
    const recorded = patchChanges(args, result);
    const patch = args.patch ?? args.patchText ?? args.input ?? args.diff;
    const parsed = recorded.length ? recorded : typeof patch === "string" ? textPatchChanges(patch) : [];
    const applied = result?.match(/^Applied patch to:\r?\n([\s\S]*?)(?:\r?\n\r?\nErrors:|$)/)?.[1];
    const paths = applied === undefined ? null : new Set(applied.split(/\r?\n/).map(line => line.replace(/ \(\d+ hunks?\)$/, "")));
    return parsed.flatMap(change => {
      const operation = fileChangeOperation(change);
      if (!operation || typeof change.path !== "string" || !change.path) return [];
      if (paths && !paths.has(change.path) && !paths.has(resolvePath?.(change.path) ?? "")) return [];
      const stats = fileChangeLineStats(recorded.length ? change : { ...change, kind: "update" });
      return [{ path: change.path, kind: operation, ...(stats ? { lineStats: stats } : {}),
        ...(typeof change.diff === "string" ? { diff: change.diff } : {}) }];
    });
  }
  const path = fileToolPath(args);
  if (typeof path !== "string" || !path) return [];
  const stats = kind === "edit" ? (Array.isArray(args.edits) ? multiEditLineStats(args) : editLineStats(fileToolEdit(args))) : null;
  return [{ path, kind: kind === "delete" ? "delete" : call.name.toLowerCase().startsWith("create") ? "add" : "update",
    ...(stats ? { lineStats: stats } : {}) }];
}

/** Bind results to the actual assistant row. Providers may reuse call IDs in later turns. */
export function toolResultsByMessage<T extends {
  role?: string; name?: string; toolCalls?: { id: string }[]; toolCallId?: string;
}>(messages: readonly T[]): Map<T, Map<string, T>> {
  const pending = new Map<string, T>();
  const matched = new Map<T, Map<string, T>>();
  for (const message of messages) {
    if (message.role === "user" && message.name !== "__steer__" && !message.name?.startsWith("__native_steered:")) pending.clear();
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) pending.set(call.id, message);
    }
    if (message.role !== "tool" || !message.toolCallId) continue;
    const owner = pending.get(message.toolCallId);
    if (!owner) continue;
    const results = matched.get(owner) ?? new Map<string, T>();
    results.set(message.toolCallId, message);
    matched.set(owner, results);
  }
  return matched;
}
