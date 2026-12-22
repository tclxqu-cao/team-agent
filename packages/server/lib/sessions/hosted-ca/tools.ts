import type { AgentEvent, CronTask, TodoItem } from "@agent/core";
import type { SubAgentDispatcher } from "@agent/native-runtime";
import {
  AskUserTool, CronCreateTool, CronDeleteTool, CronListTool, DispatchAgentTool,
  SpawnAgentTool, TodoAddTool, TodoListTool, TodoUpdateTool, WaitAgentTool,
  type AskUserRequest, type AskUserResponse, type CaRunPlan,
} from "ca-agent/host";
import { sharedCron } from "../../calendar/shared-cron";
import { customerTodoTools } from "../../todo/customer-todo-tools";
import { customerBotSessionTools } from "../../personal-agent/bot-session-tools";

export function registerCustomerTools(builder: CaRunPlan, sessionId: string, emit: (event: AgentEvent, id?: string) => void, askUser: (request: AskUserRequest, sessionId: string) => Promise<AskUserResponse>, dispatcher?: SubAgentDispatcher, allowBotTools = true): void {
  const registry = builder.getToolRegistry();
  let todos: TodoItem[] = [];
  const update = (next: TodoItem[]) => { todos = next; emit({ type: "todo_update", todos: [...next] }, sessionId); };
  for (const legacy of [new TodoAddTool(() => todos, update), new TodoUpdateTool(() => todos, update), new TodoListTool(() => todos)]) {
    registry.register({ name: `session_plan_${legacy.name.replace(/^todo_/, "")}`, description: `会话临时计划（不是个人待办）：${legacy.description}`, parameters: legacy.parameters, schema: legacy.schema, execute: legacy.execute.bind(legacy) });
  }
  for (const tool of customerTodoTools()) registry.register(tool);
  if (allowBotTools) for (const tool of customerBotSessionTools(sessionId)) registry.register(tool);
  if (dispatcher) {
    registry.register(new DispatchAgentTool((name, task, id) => dispatcher.dispatch(name, task, id)));
    if (dispatcher.dynamicTeamEnabled()) {
      registry.register(new SpawnAgentTool((input, id) => dispatcher.spawn(input, id)));
    }
    registry.register(new WaitAgentTool((id, timeout) => dispatcher.wait(id, timeout)));
  }
  const cron = sharedCron();
  registry.register(new CronCreateTool((expression, prompt, options) => cron.call("cronCreate", [expression, prompt, options]) as CronTask));
  registry.register(new CronDeleteTool(cron.tasks));
  registry.register(new CronListTool(cron.tasks));
  registry.register(new AskUserTool((request) => askUser(request, sessionId)));
}
