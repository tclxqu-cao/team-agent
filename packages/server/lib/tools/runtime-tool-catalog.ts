import { CaAgentClient } from "ca-agent/sdk";
import { agentHost } from "../../app/api/agent-host";

const client = new CaAgentClient();

export async function runtimeToolCatalog() {
  await client.connectOrStart();
  const tools = await client.toolCatalog();
  const byName = new Map(tools.map(tool => [tool.name, tool]));
  for (const tool of agentHost.getRunPlan().getToolRegistry().getDefinitions()) byName.set(tool.name, tool);
  return [...byName.values()];
}

export async function runtimeToolIds(): Promise<string[]> {
  return (await runtimeToolCatalog()).map(tool => tool.name).sort();
}
