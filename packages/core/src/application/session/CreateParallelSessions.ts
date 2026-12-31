import type { AgentType } from "../../domain/agent/agent-type.js";
import {
  parallelAgentTypes, type CreateParallelSessionsInput, type ParallelSessionGroup, type ParallelSessionIdentity,
} from "../../domain/session/ParallelSessions.js";

export async function createParallelSessions<T extends ParallelSessionIdentity>(
  input: CreateParallelSessionsInput,
  ports: {
    create(agentType: AgentType, title: string, cwd: string): Promise<T>;
    remove(id: string): Promise<void>;
    save(group: ParallelSessionGroup<T>): void | Promise<void>;
  },
): Promise<ParallelSessionGroup<T>> {
  const agentTypes = parallelAgentTypes(input.agentTypes);
  if (!input.cwd.trim()) throw new Error("请先选择会话目录");
  const results = await Promise.allSettled(agentTypes.map(type => ports.create(type, input.title, input.cwd)));
  const members = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  try {
    const failures = results.flatMap((result, index) => result.status === "rejected"
      ? [`${agentTypes[index]}：${result.reason instanceof Error ? result.reason.message : String(result.reason)}`] : []);
    if (failures.length) throw new Error(`创建会话失败：${failures.join("；")}`);
    const group: ParallelSessionGroup<T> = {
      id: crypto.randomUUID(), title: input.title, cwd: input.cwd,
      created: new Date().toISOString(), members,
    };
    await ports.save(group);
    return group;
  } catch (error) {
    // No prompts have been submitted yet. Roll back only this attempt's empty sessions.
    const rollback = await Promise.allSettled(members.map(member => ports.remove(member.id)));
    const retained = members.filter((_, index) => rollback[index].status === "rejected");
    if (retained.length) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}；部分空会话未能清理：${retained.map(member => member.agentType).join("、")}`);
    }
    throw error;
  }
}
