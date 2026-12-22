import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { HostPathPolicy, isPathInsideRoot, TOOL_APPROVAL_OPTIONS, type ToolExecutionPolicy } from "@agent/core";
import { DEFAULT_BOT_LOCAL_TOOLS, type PersonalAgentProfile } from "@agent/shared/contracts/personal-agent";
import { ToolPermissionGate, type AskUserCallback } from "ca-agent/host";

const readTools = ["read_file", "glob", "grep"];
const writeTools = ["write_file", "str_replace", "apply_patch"];
const localTools = new Set([...readTools, ...writeTools, "bash", "read_tool_output"]);

export function botLocalToolNames(profile: PersonalAgentProfile): string[] {
  const { shell, read, write } = profile.localTools ?? DEFAULT_BOT_LOCAL_TOOLS;
  return [
    ...(shell ? ["bash"] : []),
    ...(read ? readTools : []),
    ...(write ? (read ? writeTools : ["write_file"]) : []),
    ...(shell || read ? ["read_tool_output"] : []),
  ];
}

export function botDirectoryPaths(profile: PersonalAgentProfile): string[] {
  return (profile.localTools?.directories ?? []).map(path => {
    if (path === "~" || path.startsWith("~/")) return resolve(homedir(), "." + path.slice(1));
    if (!isAbsolute(path)) throw new Error("请填写完整的目录路径或用 ~/ 开头");
    return resolve(path);
  });
}

export function botDirectories(profile: PersonalAgentProfile): string[] {
  const roots = botDirectoryPaths(profile);
  if (!roots.length) return [];
  const policy = process.env.AGENT_WEB_ROOTS?.trim()
    ? HostPathPolicy.fromEnvironment(process.env.AGENT_WEB_ROOTS, homedir())
    : new HostPathPolicy(roots);
  // Validate canonical targets, but retain the user's root spelling (e.g. macOS /var vs /private/var).
  for (const root of roots) policy.assertDirectory(root);
  return [...new Set(roots)];
}

function intersectRoots(roots: string[], inherited: string[]) {
  return [...new Set(roots.flatMap(root => inherited.flatMap(other => {
    if (isPathInsideRoot(other, root)) return [root];
    return isPathInsideRoot(root, other) ? [other] : [];
  })))];
}

/** A directory grant applies to file tools only. Preserve any stricter policy supplied by the caller. */
export function botDirectoryPolicy(
  profile: PersonalAgentProfile, allowedTools: string[], inherited?: ToolExecutionPolicy,
): ToolExecutionPolicy | undefined {
  const local = profile.localTools ?? DEFAULT_BOT_LOCAL_TOOLS;
  if ((!local.read && !local.write) || !local.directories.length) return inherited;
  const roots = botDirectories(profile);
  if (inherited) {
    return {
      ...inherited,
      filesystem: {
        readRoots: local.read ? intersectRoots(roots, inherited.filesystem.readRoots) : [],
        writeRoots: local.write ? intersectRoots(roots, inherited.filesystem.writeRoots) : [],
        followSymlinks: false,
      },
    };
  }
  return {
    id: "bot-directories", name: "Bot 文件目录", enabled: true, allowedTools,
    filesystem: { readRoots: local.read ? roots : [], writeRoots: local.write ? roots : [], followSymlinks: false },
    commands: { mode: local.shell ? "unrestricted" : "deny", programs: [], inheritedEnvironment: [] },
    network: "allow",
    limits: { timeoutMs: 120000, maxOutputBytes: 1024 * 1024 },
  };
}

export function botPermissionGate(
  profile: PersonalAgentProfile,
  existing: Pick<ToolPermissionGate, "authorize">,
  ask: AskUserCallback,
): Pick<ToolPermissionGate, "authorize"> {
  const enabled = new Set(botLocalToolNames(profile));
  const local = new ToolPermissionGate({
    resolveMode: () => profile.localTools?.mode ?? DEFAULT_BOT_LOCAL_TOOLS.mode,
    requireWorkspaceWriteApproval: true,
    requestApproval: async request => {
      const command = request.toolName === "bash" ? request.args.command : undefined;
      const summary = typeof command === "string" ? "运行命令\n" + command : request.summary;
      const options = [TOOL_APPROVAL_OPTIONS[0], TOOL_APPROVAL_OPTIONS[2], TOOL_APPROVAL_OPTIONS[3]];
      const response = await ask({
        question: profile.name + " 请求执行本地操作\n" + summary,
        options, toolCallId: "",
      });
      const choice = response.selectedIndices?.[0] ?? options.findIndex(option => option.label === response.answer);
      return choice === 0 ? "allow-once" : choice === 2 ? "cancel" : "deny";
    },
  });
  return {
    authorize: (name, args, ctx) => {
      if (!localTools.has(name)) return existing.authorize(name, args, ctx);
      if (!enabled.has(name)) return Promise.resolve("deny");
      return local.authorize(name, args, ctx);
    },
  };
}
