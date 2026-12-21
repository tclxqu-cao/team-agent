import { createHash } from "node:crypto";
import { resolve } from "node:path";
import type { AgentEvent } from "../../domain/agent/entities.js";
import type { Message, ToolCall } from "../../domain/model/entities.js";
import type { ToolFileChange } from "../../domain/tool/file-change-summary.js";
import { fileToolChanges, fileToolKind, fileToolPath, toolResultsByMessage } from "../../domain/tool/file-tool-changes.js";

const MAX_ENTRIES = 2048;
const MAX_SUMMARY_BYTES = 64 * 1024;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;

/** Reuse successful tool summaries across live execution and paged reads.
 * A provider can recycle call IDs, so the ID alone is never proof of a match.
 */
export class SessionFileChangeCache {
  private readonly entries = new Map<string, { files: ToolFileChange[]; bytes: number }>();
  private bytes = 0;

  /** Each run owns its pending calls. Only compact results outlive the run. */
  startRun(sessionId: string, cwd?: string): (event: AgentEvent) => void {
    const pending = new Map<string, ToolCall>();
    return event => {
      if (event.type === "tool_call") {
        const call = event.toolCall;
        if (fileToolKind(call)) pending.set(call.id, call);
        else pending.delete(call.id);
      } else if (event.type === "tool_result") {
        const result = event.result;
        const call = pending.get(result.toolCallId);
        pending.delete(result.toolCallId);
        if (call && !result.isError) this.lookup(sessionId, call, result.content, cwd);
      }
    };
  }

  /** Rebuild missing entries from this page, without fetching additional history. */
  project(sessionId: string, messages: Message[], cwd?: string): Message[] {
    if (!messages.some(message => message.toolCalls?.some(call => !call.fileChanges && fileToolKind(call)))) return messages;
    const results = toolResultsByMessage(messages);
    if (!results.size) return messages;
    let projected: Message[] | undefined;
    for (const [index, message] of messages.entries()) {
      const tools = results.get(message);
      if (!tools || !message.toolCalls) continue;
      let calls: ToolCall[] | undefined;
      for (const [position, call] of message.toolCalls.entries()) {
        const result = tools.get(call.id);
        if (!result || result.isError || result.toolResultRef || call.fileChanges) continue;
        const files = this.lookup(sessionId, call, result.content, cwd);
        if (!files) continue;
        calls ??= [...message.toolCalls];
        calls[position] = { ...call, fileChanges: files };
      }
      if (!calls) continue;
      projected ??= [...messages];
      projected[index] = { ...message, toolCalls: calls };
    }
    return projected ?? messages;
  }

  private lookup(sessionId: string, call: ToolCall, result: string, cwd?: string) {
    const kind = fileToolKind(call);
    if (!kind || typeof result !== "string") return undefined;
    const base = typeof call.arguments.cwd === "string" ? resolve(cwd ?? "", call.arguments.cwd) : cwd;
    // A write summary depends only on its target. Don't serialize the file
    // contents every time the same history page is opened.
    const input = kind === "write" || kind === "delete" ? fileToolPath(call.arguments) : call.arguments;
    let key: string;
    try {
      const scope = kind === "patch" && result.startsWith("Applied patch to:") ? base : undefined;
      key = createHash("sha256")
        .update(JSON.stringify([sessionId, call.id, call.name, input, scope]))
        .update(kind === "patch" ? result : "")
        .digest("hex");
    } catch {
      // Optional display metadata must never interrupt an agent's event stream.
      return undefined;
    }
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached.files;
    }
    const files = fileToolChanges(call, result, base ? raw => resolve(base, raw) : undefined).map(({ path, kind, lineStats }) => ({
      path, kind, ...(lineStats ? { lineStats } : {}),
    }));
    if (!files.length) return undefined;
    const bytes = Buffer.byteLength(JSON.stringify(files));
    if (bytes > MAX_SUMMARY_BYTES) return undefined;
    this.entries.set(key, { files, bytes });
    this.bytes += bytes;
    while (this.entries.size > MAX_ENTRIES || this.bytes > MAX_CACHE_BYTES) {
      const oldest = this.entries.keys().next().value!;
      this.bytes -= this.entries.get(oldest)!.bytes;
      this.entries.delete(oldest);
    }
    return files;
  }
}
