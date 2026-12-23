import { createHash } from "node:crypto";
import { BOT_TOOLS, isBotDelegationTool, TodoError, type ITool } from "@agent/core";
import { PERSONAL_AGENT_SESSION_ID, isPersonalAgentSessionId, type PersonalAgentProfile } from "@agent/shared/contracts/personal-agent";
import { z } from "zod";
import { botSchedule } from "./bot-schedules";
import { parseBotToolArguments } from "./bot-tool-arguments";
import { dispatchPersonalAgentTask, inspectPersonalAgentDelegation, type PersonalAgentDelegationHost } from "./personal-agent-delegation";
import {
  deletePersonalAgentBot,
  insertPersonalAgentBot,
  listPersonalAgentBots,
  listPersonalAgentToolAccess,
  personalAgentDelegationChain,
  personalAgentDelegationRepository,
  personalAgentBotForSession,
  personalAgentToolSource,
  readPersonalAgentProfile,
  updatePersonalAgentProfile,
} from "./personal-agent-store";

const botId = z.string().min(1).max(200);
const requestId = z.string().trim().min(1).max(128);
const name = z.string().trim().min(1).max(80);
const instructions = z.string().trim().max(4000);
const version = z.string().regex(/^[a-f0-9]{64}$/);
const get = z.object({ botId }).strict();
const create = z.object({ requestId, name, instructions: instructions.optional() }).strict();
const update = z.object({ botId, version, name: name.optional(), instructions: instructions.optional() }).strict()
  .refine(input => input.name !== undefined || input.instructions !== undefined, "请提供要修改的字段");
const remove = z.object({ botId, version }).strict();
const delegate = z.object({ botId, requestId, task: z.string().trim().min(1).max(12000) }).strict();
const status = z.object({ sessionId: botId }).strict();

function digest(values: unknown): string {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function visibleBot(botId: string, profile: PersonalAgentProfile) {
  const canManage = profile.allowAgentManagement === true;
  return {
    botId, name: profile.name, canDelegate: profile.allowAgentDelegation === true, canManage,
    ...(canManage ? { instructions: profile.instructions, version: digest(profile), canDelete: botId !== PERSONAL_AGENT_SESSION_ID } : {}),
  };
}

function manageableBot(botId: string, version: string): PersonalAgentProfile {
  const profile = readPersonalAgentProfile(botId);
  if (!profile.allowAgentManagement) throw new TodoError("FORBIDDEN", "请先在 Bot 设置中允许其他 Agent 管理");
  if (digest(profile) !== version) throw new TodoError("VERSION_CONFLICT", "Bot 已更新，请重新读取后再操作");
  return profile;
}

async function delegationHost(): Promise<PersonalAgentDelegationHost> {
  const { agentHost } = await import("../../app/api/agent-host");
  return {
    start: (task, sessionId) => agentHost.startRun(task, sessionId, undefined, {
      profileId: readPersonalAgentProfile(personalAgentBotForSession(sessionId)).modelProfileId,
    }),
    phase: sessionId => agentHost.pendingQuestionIds(sessionId).size ? "waiting_for_human"
      : agentHost.isSessionRunning(sessionId) ? "running" : "idle",
  };
}

export async function callBotSessionTool(tool: string, args: unknown, callerSessionId: string) {
  if (!callerSessionId) throw new TodoError("FORBIDDEN", "Bot 工具需要 AgentRoam 会话");
  const { sessionId: sourceSessionId, botId: sourceBotId } = personalAgentToolSource(callerSessionId);
  if (tool === "bot_schedule") {
    if (!sourceBotId) throw new TodoError("FORBIDDEN", "定时工具仅供 Bot 本人的会话使用");
    return botSchedule(args, sourceBotId, sourceSessionId, readPersonalAgentProfile(sourceBotId));
  }
  if (sourceBotId && !isBotDelegationTool(tool)) {
    throw new TodoError("FORBIDDEN", "Bot 会话只能调用其他 Bot 和查询派发结果");
  }
  if (sourceBotId && readPersonalAgentProfile(sourceBotId).delegationEnabled === false) {
    throw new TodoError("FORBIDDEN", "当前 Bot 已关闭对外委派");
  }
  switch (tool) {
    case "bot_list":
      parseBotToolArguments(z.object({}).strict(), args);
      if (sourceBotId) {
        const chain = personalAgentDelegationChain(sourceSessionId);
        const bots = listPersonalAgentToolAccess().filter(bot => bot.canDelegate && !chain.has(bot.botId))
          .map(({ botId, name, canDelegate }) => ({ botId, name, canDelegate }));
        return { bots, canCreate: false };
      }
      return { bots: listPersonalAgentToolAccess(), canCreate: readPersonalAgentProfile().allowAgentBotCreation === true };
    case "bot_get": {
      const { botId } = parseBotToolArguments(get, args);
      const profile = readPersonalAgentProfile(botId);
      if (!profile.allowAgentDelegation && !profile.allowAgentManagement) throw new TodoError("FORBIDDEN", "此 Bot 未授权给其他 Agent");
      return visibleBot(botId, profile);
    }
    case "bot_create": {
      const input = parseBotToolArguments(create, args);
      if (!readPersonalAgentProfile().allowAgentBotCreation) throw new TodoError("FORBIDDEN", "请先在默认 Bot 的设置中允许其他 Agent 创建 Bot");
      const id = "created-" + digest([sourceSessionId, input.requestId]);
      const existing = listPersonalAgentBots().find(bot => bot.id === id);
      if (existing) return visibleBot(id, readPersonalAgentProfile(id));
      insertPersonalAgentBot({
        name: input.name, instructions: input.instructions ?? "", memory: "", projectIds: [], skills: [],
        allowAgentManagement: true, allowAgentDelegation: false, computerEnabled: false, agentTypes: [],
        dispatchPermissionMode: "full-access",
      }, id);
      return visibleBot(id, readPersonalAgentProfile(id));
    }
    case "bot_update": {
      const { botId, version, ...patch } = parseBotToolArguments(update, args);
      const previous = manageableBot(botId, version);
      if (!updatePersonalAgentProfile(botId, { ...previous, ...patch }, previous)) {
        throw new TodoError("VERSION_CONFLICT", "Bot 已更新，请重新读取后再操作");
      }
      return visibleBot(botId, readPersonalAgentProfile(botId));
    }
    case "bot_delete": {
      const { botId, version } = parseBotToolArguments(remove, args);
      if (botId === PERSONAL_AGENT_SESSION_ID) throw new TodoError("FORBIDDEN", "默认 Bot 无法删除");
      manageableBot(botId, version);
      deletePersonalAgentBot(botId);
      return { botId, deleted: true };
    }
    case "bot_delegate": {
      const input = parseBotToolArguments(delegate, args);
      const host = await delegationHost();
      if (!readPersonalAgentProfile(input.botId).allowAgentDelegation) throw new TodoError("FORBIDDEN", "请先在 Bot 设置中允许其他 Agent 调用");
      return dispatchPersonalAgentTask({ ...input, sourceSessionId }, host, personalAgentDelegationRepository);
    }
    case "bot_delegate_status":
      return inspectPersonalAgentDelegation(sourceSessionId, parseBotToolArguments(status, args).sessionId, await delegationHost(), personalAgentDelegationRepository);
    default:
      throw new TodoError("INVALID_ARGUMENT", "未知 Bot 工具");
  }
}

export function customerBotSessionTools(sessionId: string): ITool[] {
  const personal = isPersonalAgentSessionId(sessionId);
  return BOT_TOOLS.filter(tool => tool.name === "bot_schedule" ? personal : !personal || isBotDelegationTool(tool.name)).map(tool => ({
    name: tool.name, description: tool.description, parameters: tool.inputSchema,
    ...(tool.name === "bot_schedule" ? { authorization: "direct" as const, networkAccess: "none" as const } : {}),
    schema: z.record(z.unknown()),
    async execute(input, context) {
      try {
        context.signal?.throwIfAborted();
        return { toolCallId: "", content: JSON.stringify(await callBotSessionTool(tool.name, input, sessionId)) };
      } catch (error) {
        if (error instanceof TodoError && error.code === "FORBIDDEN") {
          // Preserve the policy signal consumed by Harness alongside the model's recovery guidance.
          return { toolCallId: "", content: JSON.stringify({ code: "TOOL_POLICY_DENIED", message: error.message }), isError: true };
        }
        return { toolCallId: "", content: error instanceof z.ZodError ? "Bot 工具参数格式有误" : error instanceof Error ? error.message : "Bot 工具调用失败", isError: true };
      }
    },
  }));
}
