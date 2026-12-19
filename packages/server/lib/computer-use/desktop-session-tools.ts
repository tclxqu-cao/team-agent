import { z } from "zod";
import type { ITool, ToolContext, ToolResult } from "@agent/core";

export type DesktopSessionAction = "lock" | "unlock";
export type DesktopSessionCommand = (action: DesktopSessionAction, signal?: AbortSignal) => Promise<{ locked: boolean }>;

/** Fixed local service operation. Credentials never enter model arguments or results. */
export async function requestDesktopSessionAction(action: DesktopSessionAction, signal?: AbortSignal): Promise<{ locked: boolean }> {
  const url = new URL(process.env.AGENTROAM_LOCAL_SERVICE_URL || "http://invalid");
  const token = process.env.AGENTROAM_LOCAL_SERVICE_TOKEN;
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !token || !/^[a-f0-9]{64}$/.test(token)) throw new Error("本机桌面服务未连接");
  const response = await fetch(new URL("/api/desktop-unlock", url), {
    method: "POST", redirect: "error", headers: { "content-type": "application/json", "x-agentroam-desktop-token": token },
    body: JSON.stringify({ action }), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
  });
  const result = await response.json() as { locked?: boolean; unlocked?: boolean; error?: string };
  if (!response.ok || (action === "lock" ? result.locked !== true : result.unlocked !== true)) throw new Error(result.error || "未确认桌面状态改变");
  return { locked: action === "lock" };
}

export class DesktopSessionTool implements ITool {
  readonly authorization = "direct" as const;
  readonly schema = z.object({}).strict();
  readonly parameters = { type: "object" as const, properties: {}, additionalProperties: false };
  readonly name: string;
  readonly description: string;
  constructor(private readonly action: DesktopSessionAction, private readonly command: DesktopSessionCommand) {
    this.name = `desktop_${action}`;
    this.description = action === "lock"
      ? "Lock this Mac when the user asks to lock their computer or screen (锁屏、锁定电脑). No arguments. The returned locked=true confirms completion. Do not call computer.observe or screenshot afterward, because that can automatically unlock the desktop."
      : "Unlock this Mac when the user asks to unlock their computer (解锁电脑、解锁桌面). Uses the password already saved in Mac settings. No password or other arguments. Confirm success from locked=false. Never request or repeat the password.";
  }
  async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    try {
      this.schema.parse(params);
      ctx.signal?.throwIfAborted();
      const result = await this.command(this.action, ctx.signal);
      if (result.locked !== (this.action === "lock")) throw new Error("未确认桌面状态改变");
      return { toolCallId: "", content: JSON.stringify(result) };
    } catch { return { toolCallId: "", isError: true, content: JSON.stringify({ error: "desktop_session_failed", message: "操作未完成，请检查桌面连接、权限和已保存的密码" }) }; }
  }
}
