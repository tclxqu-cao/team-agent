const botId = { type: "string", minLength: 1, maxLength: 200 };
const requestId = { type: "string", minLength: 1, maxLength: 128 };
const name = { type: "string", minLength: 1, maxLength: 80 };
const instructions = { type: "string", maxLength: 4000 };
const version = { type: "string", pattern: "^[a-f0-9]{64}$" };

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[] = []) {
  return { name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } };
}

export const BOT_TOOLS = [
  tool("bot_list", "列出当前 Agent 可以调用或管理的 AgentRoam Bot，返回 Bot ID 和授权。", {}),
  tool("bot_get", "读取已授权的 Bot。修改或删除之前先读取 version。", { botId }, ["botId"]),
  tool("bot_create", "仅在用户要求创建 Bot 时使用。重试沿用同一 requestId。创建后在我的 Bot 中可见。", {
    requestId, name, instructions,
  }, ["requestId", "name"]),
  tool("bot_update", "按用户要求修改 Bot 名称或身份与规则。使用 bot_get 返回的 version。", {
    botId, version, name, instructions,
  }, ["botId", "version"]),
  tool("bot_delete", "仅在用户明确要求删除此 Bot 时使用。使用 bot_get 返回的 version，默认 Bot 无法删除。", {
    botId, version,
  }, ["botId", "version"]),
  tool("bot_delegate", "将用户交办的任务派给已授权的 Bot。返回执行会话 ID。重试沿用同一 requestId。", {
    botId, requestId, task: { type: "string", minLength: 1, maxLength: 12000 },
  }, ["botId", "requestId", "task"]),
  tool("bot_delegate_status", "查询当前会话派出的 Bot 任务状态和结果。", {
    sessionId: { type: "string", minLength: 1, maxLength: 200 },
  }, ["sessionId"]),
];

export function isBotTool(name: string): boolean {
  return BOT_TOOLS.some(tool => tool.name === name);
}

export function isBotDelegationTool(name: string): boolean {
  return name === "bot_list" || name === "bot_delegate" || name === "bot_delegate_status";
}
