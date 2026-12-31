import { classifyToolPermission, type ToolPermissionMode } from "@agent/core";

export function classifyClaudePermission(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
) {
  const normalizedName = normalizeClaudeToolName(toolName);
  const normalizedInput = normalizeClaudeToolInput(normalizedName, input);
  return classifyToolPermission(normalizedName, normalizedInput, cwd);
}

export function requiresClaudeApproval(
  permissionMode: ToolPermissionMode,
  classification: ReturnType<typeof classifyClaudePermission>,
): boolean {
  if (permissionMode === "full-access") return false;
  if (permissionMode === "request-approval") return classification.kind !== "safe";
  // Auto mode is intentionally narrower for native Claude sessions than the
  // generic local-agent policy: command execution and network access can both
  // cross a privilege boundary even when their inputs look benign.
  return classification.risky || [
    "shell",
    "network",
    "external-write",
    "remote",
    "risky-local",
    "unknown",
  ].includes(classification.kind);
}

function normalizeClaudeToolName(toolName: string): string {
  const compact = toolName.replace(/[^a-z]/gi, "").toLowerCase();
  const names: Record<string, string> = {
    read: "read_file",
    glob: "glob",
    grep: "grep",
    write: "write_file",
    edit: "str_replace",
    multiedit: "str_replace",
    bash: "bash",
    webfetch: "web_fetch",
    websearch: "web_search",
  };
  return names[compact] ?? `claude_${compact || "unknown"}`;
}

function normalizeClaudeToolInput(toolName: string, input: Record<string, unknown>): Record<string, unknown> {
  if ((toolName === "write_file" || toolName === "str_replace") && typeof input.file_path !== "string" && typeof input.path === "string") {
    return { ...input, file_path: input.path };
  }
  return input;
}
