import { BOT_SCHEDULE_INSTRUCTIONS, type AgentEvent, type IAgentLoop, type ISessionStore, type NativeAgentType, type Session } from "@agent/core";
import type { NativeRuntimeService } from "../native-runtime/native-runtime-service";
import type { PersonalAgentProfile } from "@agent/shared/contracts/personal-agent";

export const BOT_RUNTIME_MARKER = "personalAgentRuntime";
export const BOT_RUNTIME_IDS = "personalAgentRuntimeIds";
export const BOT_EXECUTION_INSTRUCTIONS = "当前是已触发的定时任务，请直接执行任务，在原对话回复结果。禁止重复安排任务。在最终回复前调用 bot_schedule，action=report，summary 写明证据，有充分证据完成时 outcome=succeeded，否则 outcome=failed。";

type BotRuntime = Pick<NativeRuntimeService, "create" | "run" | "abort" | "setPermissionMode" | "steer">;

function persona(profile: PersonalAgentProfile): string {
  return [
    "你是 AgentRoam 的 Bot：" + profile.name,
    "按原对话中的语言回复用户。仅在用户授权的范围内使用当前引擎的工具。",
    BOT_SCHEDULE_INSTRUCTIONS,
    "当前服务时间为 " + new Date().toISOString() + "，时区为 " + Intl.DateTimeFormat().resolvedOptions().timeZone + "。",
    profile.delegationEnabled === false ? "此 Bot 已关闭任务委派。" :
      "需要其他 Bot 协作时，先用 bot_list 查找已授权的目标，用 bot_delegate 交办，再用 bot_delegate_status 查询进展。",
    profile.instructions ? "用户设置的工作规则：\n" + profile.instructions : "",
    profile.memoryEnabled !== false && profile.memory ? "用户的记忆：\n" + profile.memory : "",
  ].filter(Boolean).join("\n\n");
}

function transferableHistory(session: Session): string {
  const messages = session.messages.filter(message => (message.role === "user" || message.role === "assistant") && message.content);
  // The host already saved the input of this turn. Only transfer earlier messages.
  return messages.slice(0, -1).slice(-16)
    .map(message => (message.role === "user" ? "用户" : "助手") + "：" + message.content.slice(-1200)).join("\n");
}

function isMissingSession(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && (error.code === "SESSION_NOT_FOUND" || error.code === "INVALID_SESSION_ID");
}

function usesOwnPermissionPreset(engine: NativeAgentType): boolean {
  return engine === "deepseek-harness" || engine === "grok" || engine === "agy";
}

export class BotConversationEngine implements IAgentLoop {
  private aborted = false;
  private nativeId?: string;
  private started = false;
  private stopSent = false;
  readonly pendingQuestions = new Set<string>();

  constructor(
    private readonly engine: NativeAgentType,
    private readonly bot: PersonalAgentProfile,
    private readonly cwd: string,
    private readonly store: Pick<ISessionStore, "get" | "update">,
    private readonly runtime: BotRuntime,
    private readonly scheduled = false,
    private readonly botMemoryId?: string,
  ) {}

  private async startBackingSession(session: Session) {
    const current = session.metadata[BOT_RUNTIME_MARKER];
    // Earlier native turns contain the injected persona in their own history.
    // Toggling memory starts a fresh backing thread and transfers only visible chat.
    if (current && typeof current === "object" && "engine" in current && current.engine === this.engine
      && "id" in current && typeof current.id === "string"
      && (!("memoryEnabled" in current) || current.memoryEnabled !== false) === (this.bot.memoryEnabled !== false)) {
      return { id: current.id, fresh: false };
    }
    return this.createBackingSession(session.id);
  }

  private async createBackingSession(sessionId: string) {
    const created = await this.runtime.create({ agentType: this.engine, cwd: this.cwd, title: "Bot conversation",
      botTools: this.bot.delegationEnabled === false ? "self" : "delegate" });
    const current = await this.store.get(sessionId);
    if (!current) throw new Error("Bot 会话已删除");
    const ids = Array.isArray(current.metadata[BOT_RUNTIME_IDS]) ? current.metadata[BOT_RUNTIME_IDS] : [];
    await this.store.update(sessionId, { metadata: {
      ...current.metadata,
      [BOT_RUNTIME_MARKER]: { id: created.id, engine: this.engine, memoryEnabled: this.bot.memoryEnabled !== false },
      [BOT_RUNTIME_IDS]: [...ids, created.id],
    } });
    return { id: created.id, fresh: true };
  }

  async *run(input: string, sessionId: string, images?: string[]): AsyncIterable<AgentEvent> {
    if (this.aborted) { yield { type: "turn_aborted" }; return; }
    const session = await this.store.get(sessionId);
    if (!session) throw new Error("Bot 会话不存在");
    let backing = await this.startBackingSession(session);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        this.nativeId = backing.id;
        if (this.aborted) { yield { type: "turn_aborted" }; return; }
        this.started = false;
        try {
          if (!usesOwnPermissionPreset(this.engine)) await this.runtime.setPermissionMode(backing.id, this.bot.localTools?.mode ?? "full-access");
          if (this.aborted) { yield { type: "turn_aborted" }; return; }
          const context = backing.fresh ? transferableHistory(session) : "";
          const prompt = [
            persona(this.bot),
            this.scheduled && BOT_EXECUTION_INSTRUCTIONS,
            context && "以下是原 Bot 会话中最近的消息，供你续聊：\n" + context,
            "用户本轮消息：\n" + input,
          ].filter(Boolean).join("\n\n");
          const allowBotTools = this.bot.delegationEnabled === false ? "self" : "delegate";
          for await (const event of this.runtime.run(backing.id, prompt, images, undefined, undefined, "desktop", {
            allowBotTools, botMemoryId: this.botMemoryId,
          })) {
            this.started = true;
            if (this.aborted) this.stop();
            if (String(event.type) === "run_admitted") continue;
            if (event.type === "ask_user") this.pendingQuestions.add(event.questionId);
            if (event.type === "approval_resolved") this.pendingQuestions.delete(event.questionId);
            // The Bot has its own persisted run and SSE cursor.
            const forwarded = { ...event } as AgentEvent & { _nativeRunId?: string; _nativeSequence?: number };
            delete forwarded._nativeRunId;
            delete forwarded._nativeSequence;
            yield forwarded;
          }
          return;
        } catch (error) {
          if (attempt || backing.fresh || this.started || !isMissingSession(error)) throw error;
          backing = await this.createBackingSession(sessionId);
        }
      }
    } finally {
      this.pendingQuestions.clear();
      this.nativeId = undefined;
    }
  }

  async steer(input: string): Promise<boolean> {
    return this.nativeId && this.started && !this.aborted
      ? this.runtime.steer(this.nativeId, input) : false;
  }

  private stop() {
    if (!this.nativeId || !this.started || this.stopSent) return;
    this.stopSent = true;
    void this.runtime.abort(this.nativeId).catch(() => { this.stopSent = false; });
  }

  abort() {
    this.aborted = true;
    this.stop();
  }
}
