import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_BOT_LOCAL_TOOLS, type PersonalAgentProfile } from "@agent/shared/contracts/personal-agent";
import { botDirectoryPolicy, botLocalToolNames, botPermissionGate } from "./bot-local-tools";

const bot: PersonalAgentProfile = { name: "Bot", instructions: "", memory: "", skills: [], projectIds: [] };
const context = { workingDirectory: process.cwd(), sessionId: "one" };

describe("Bot local tools", () => {
  it("keeps the caller's narrower filesystem and command grants", () => {
    const root = process.cwd();
    const restricted = { ...bot, localTools: { ...DEFAULT_BOT_LOCAL_TOOLS, directories: [root] } };
    vi.stubEnv("AGENT_WEB_ROOTS", root);
    try {
      const inherited = botDirectoryPolicy(restricted, ["read_file"])!;
      inherited.filesystem = { readRoots: [join(root, "subdir")], writeRoots: [], followSymlinks: true };
      inherited.commands.mode = "deny";
      const merged = botDirectoryPolicy(restricted, ["bash", "write_file"], inherited);
      expect(merged).toEqual({ ...inherited, filesystem: { ...inherited.filesystem, followSymlinks: false } });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("gives a legacy Bot full local access independently of its dispatch mode", async () => {
    const existing = { authorize: vi.fn(async () => "deny" as const) };
    const ask = vi.fn();
    const gate = botPermissionGate({ ...bot, dispatchPermissionMode: "request-approval" }, existing, ask);
    expect(botDirectoryPolicy(bot, botLocalToolNames(bot))).toBeUndefined();
    expect(await gate.authorize("bash", { command: "printf test" }, context)).toBe("allow");
    expect(await gate.authorize("write_file", { file_path: "/outside" }, context)).toBe("allow");
    expect(await gate.authorize("mcp_external", {}, context)).toBe("deny");
    expect(existing.authorize).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks per command and workspace write even with a full access session", async () => {
    const ask = vi.fn().mockResolvedValueOnce({ selectedIndices: [0] })
      .mockResolvedValueOnce({ selectedIndices: [1] }).mockResolvedValueOnce({ selectedIndices: [2] });
    const gate = botPermissionGate({ ...bot, localTools: { ...DEFAULT_BOT_LOCAL_TOOLS, mode: "request-approval" } },
      { authorize: async () => "allow" }, ask);
    expect(await gate.authorize("read_file", { file_path: "notes" }, context)).toBe("allow");
    const args = { command: "printf hello" };
    expect(await gate.authorize("bash", args, context)).toBe("allow");
    expect(await gate.authorize("bash", args, context)).toBe("deny");
    expect(await gate.authorize("write_file", { file_path: "notes" }, context)).toBe("cancel");
    expect(ask).toHaveBeenCalledTimes(3);
    expect(ask.mock.calls[0][0].question).toContain(args.command);
  });

  it("respects independent tool switches even if a disabled operation is requested", async () => {
    const localTools = { ...DEFAULT_BOT_LOCAL_TOOLS, shell: false, read: false };
    const writeOnly = { ...bot, localTools };
    expect(botLocalToolNames(writeOnly)).toEqual(["write_file"]);
    const gate = botPermissionGate(writeOnly, { authorize: async () => "allow" }, vi.fn());
    expect(await gate.authorize("bash", {}, context)).toBe("deny");
    expect(await gate.authorize("read_file", {}, context)).toBe("deny");
    const readOnly = { ...bot, localTools: { ...localTools, read: true, write: false } };
    expect(botLocalToolNames(readOnly)).toEqual(["read_file", "glob", "grep", "read_tool_output"]);
  });
});
