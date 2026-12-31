import type { Message as OpenCodeMessage, ToolPart } from "@opencode-ai/sdk";
import type { RuntimeBackgroundJob, RuntimeBackgroundJobOutput } from "../execution/background-jobs.js";

export type OpenCodeBackgroundJobs = Map<string, RuntimeBackgroundJobOutput>;

// A completed shell *tool call* can leave its process running in the background.
export function recordBackgroundShell(jobs: OpenCodeBackgroundJobs, part: ToolPart) {
  if (part.tool !== "shell" || part.state.status !== "completed") return;
  const { input, metadata, time } = part.state;
  const id = metadata?.shellID;
  if (metadata?.status !== "running" || typeof id !== "string" || !id || jobs.has(id)) return;
  const job: RuntimeBackgroundJob = {
    id, kind: "shell", scope: "session", status: "running", startedAt: time.start,
    label: typeof input.command === "string" ? input.command : "Shell",
    canStop: false, outputBytes: 0,
  };
  jobs.set(id, { job, output: "", truncated: false });
}

// OpenCode inserts a synthetic notification, not another prompt. The command may
// contain raw quotes, redirections and newlines, so this is not an XML document.
export function recordBackgroundResult(jobs: OpenCodeBackgroundJobs, info: OpenCodeMessage, text: string): boolean {
  if (info.role !== "user" || !("type" in info) || info.type !== "synthetic") return false;
  const metadata = "metadata" in info && info.metadata && typeof info.metadata === "object" ? info.metadata : {};
  const header = /^<(?:background-result kind="(shell|subagent)"|shell) (?:id|sessionID)="([^"]+)" state="([^"]+)" (?:command|description)="/.exec(text);
  if (!header) return false;
  const [, kind = "shell", id, state] = header;
  const end = text.startsWith("<shell ") ? "\n</shell>" : "\n</background-result>";
  const separator = text.indexOf('">\n', header[0].length);
  if (separator < 0 || !text.endsWith(end)) return false;

  const previous = jobs.get(id)?.job;
  const output = text.slice(separator + 3, -end.length);
  const exit = "exit" in metadata && typeof metadata.exit === "number" ? metadata.exit : undefined;
  const status = ["cancelled", "canceled", "killed", "stopped", "aborted"].includes(state) ? "killed"
    : state === "completed" && !exit ? "completed" : "failed";
  const job: RuntimeBackgroundJob = {
    id, kind, scope: "session", status, canStop: false,
    label: text.slice(header[0].length, separator) || previous?.label || (kind === "shell" ? "Shell" : "子智能体"),
    detail: kind === "subagent" ? "子智能体" : exit === undefined ? "Shell" : `Shell · 退出码 ${exit}`,
    startedAt: previous?.startedAt ?? info.time.created,
    ...(previous ? { finishedAt: info.time.created } : {}),
    outputBytes: Buffer.byteLength(output),
  };
  jobs.set(id, { job, output, truncated: "truncated" in metadata && metadata.truncated === true });
  return true;
}
