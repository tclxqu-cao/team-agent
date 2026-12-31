import { isAbsolute, win32 } from "node:path";
import { memoryReferencePreview } from "@agent/core";

export interface CodexThread {
  id: string;
  parentThreadId: string | null;
  preview: string;
  name: string | null;
  createdAt: number;
  updatedAt: number;
  status: { type: string; activeFlags?: string[] };
  path: string | null;
  cwd: string;
  source: unknown;
  turns: CodexTurn[];
  projectId?: string | null;
}

export interface CodexTurn {
  id: string;
  status: string;
  items: CodexItem[];
  generatedImagePaths?: Map<string | undefined, string[]>;
  completionDurationMs?: number;
  error?: { message?: string } | null;
}

export type CodexItem = Record<string, unknown> & { type: string; id?: string };

export function mergeGrowingCodexTurnItems(previous: CodexItem[], refreshed: CodexItem[]): CodexItem[] {
  const refreshedById = new Map(
    refreshed.flatMap((item) => typeof item.id === "string" ? [[item.id, item] as const] : []),
  );
  const previousIds = new Set(
    previous.flatMap((item) => typeof item.id === "string" ? [item.id] : []),
  );
  return [
    ...previous.flatMap((item) => {
      if (typeof item.id !== "string") return [];
      return [refreshedById.get(item.id) ?? item];
    }),
    ...refreshed.filter((item) => typeof item.id !== "string" || !previousIds.has(item.id)),
  ];
}

export function rolloutPaths(threads: CodexThread[], platform: NodeJS.Platform): string[] {
  return threads.flatMap((thread) => {
    if (!thread.path) return [];
    const absolute = platform === "win32" ? win32.isAbsolute(thread.path) : isAbsolute(thread.path);
    return absolute ? [thread.path] : [];
  });
}

export function codexSessionTitle(thread: CodexThread): string {
  const name = thread.name?.trim();
  if (name && memoryReferencePreview(name) === undefined) return name;
  // Exec previews can contain the entire first prompt. Read at most two UTF-16
  // code units per title character, leaving the transcript untouched.
  const limit = 60;
  const rawPreview = thread.preview?.trim() ?? "";
  const preview = (memoryReferencePreview(rawPreview) ?? rawPreview).slice(0, limit * 2);
  return preview ? Array.from(preview).slice(0, limit).join("") : "Codex session";
}

export function codexSourceLabel(source: unknown): string {
  if (source === "vscode") return "Codex Desktop";
  if (source === "cli") return "Codex CLI";
  if (source === "exec") return "Codex Exec";
  if (source === "appServer") return "Customer Agent / Codex";
  if (source && typeof source === "object" && "custom" in source) {
    return String((source as { custom: unknown }).custom);
  }
  return "Codex";
}
