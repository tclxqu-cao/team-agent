import { ToolRegistry } from "../../domain/tool/ToolRegistry.js";
import { SkillRegistry } from "../../domain/skill/SkillRegistry.js";
import {
  DispatchAgentTool, SkillDiscoverTool, SkillLoadTool, SpawnAgentTool, WaitAgentTool, registerBuiltinTools,
} from "../../infrastructure/tools/builtin/index.js";

/** The catalog publishes descriptors. Execution tools receive real ports when a run starts. */
export function caToolCatalog() {
  const registry = new ToolRegistry();
  registerBuiltinTools(registry);
  const skills = new SkillRegistry();
  registry.register(new SkillDiscoverTool(skills, null));
  registry.register(new SkillLoadTool(skills, null));
  const unavailable = async () => ({
    status: "failed" as const, agentName: "", subSessionId: "", error: "Dispatch requires an active AgentRoam run",
  });
  registry.register(new DispatchAgentTool(unavailable));
  registry.register(new SpawnAgentTool(unavailable));
  registry.register(new WaitAgentTool(unavailable));
  return registry.getDefinitions();
}
