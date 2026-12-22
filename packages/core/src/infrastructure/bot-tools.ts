const botId = { type: "string", minLength: 1, maxLength: 200 };
const requestId = { type: "string", minLength: 1, maxLength: 128 };
const name = { type: "string", minLength: 1, maxLength: 80 };
const instructions = { type: "string", maxLength: 4000 };
const version = { type: "string", pattern: "^[a-f0-9]{64}$" };

export const BOT_SCHEDULE_INSTRUCTIONS = "用户要求你到点或周期执行时，用 bot_schedule 管理自己的日历任务，到点在本对话执行。只有明确指定项目 Agent 时才另行派发。以工具回执确认成功，不要重复创建。";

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
  tool("bot_schedule", BOT_SCHEDULE_INSTRUCTIONS +
    " create 需 title、task 和 at 或 cron 二选一。用 list、get 查询。update、pause、resume、delete 需 taskId 和最新 expectedVersion。写操作提供 requestId，重试沿用。定时执行时仅用 report 回报本次 outcome 和 summary。", {
    action: { type: "string", enum: ["create", "list", "get", "update", "pause", "resume", "delete", "report"] },
    requestId, taskId: { type: "string" }, expectedVersion: { type: "integer", minimum: 1 },
    title: { type: "string", maxLength: 120 }, task: { type: "string", maxLength: 12000 },
    at: { type: "string", description: "含时区的 ISO 8601 时间" },
    cron: { type: "string", description: "五段 cron，例如每天 8 点为 0 8 * * *" },
    timeZone: { type: "string", description: "IANA 时区，默认使用服务端时区" },
    outcome: { type: "string", enum: ["succeeded", "failed"] }, summary: { type: "string", maxLength: 2000 },
  }, ["action"]),
];

export function isBotTool(name: string): boolean {
  return BOT_TOOLS.some(tool => tool.name === name);
}

export function isBotDelegationTool(name: string): boolean {
  return name === "bot_list" || name === "bot_delegate" || name === "bot_delegate_status";
}
