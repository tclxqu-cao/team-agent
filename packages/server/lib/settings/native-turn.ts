import { dirname } from "node:path";
import { existsSync } from "node:fs";
import { SkillLoader, type SkillMeta } from "@agent/core";
import { businessCatalog, type BusinessCatalog } from "./business-catalog";
import { sharedSettings, type SharedSettings } from "./shared-settings";
import { importedSkill } from "./skill-bundle";

/** Third-party built-ins are engine-owned. Enforce the local skill policy here
 * and the local MCP policy at tool invocation, not via the prompt alone. */
export async function nativeTurnInput(input: string, ids?: string[], catalog?: BusinessCatalog, settings?: SharedSettings) {
  const command = /^\/([^\s/]+)(?:\s|$)/.exec(input)?.[1];
  if (!ids?.length && !command) return input;
  const c = catalog ?? businessCatalog();
  const config = settings ?? sharedSettings().read();
  const instructions: string[] = [];
  const roles = [];
  for (const id of new Set(ids)) {
    if (!config.activeAgentIds.includes(id)) throw new Error("所选智能体已隐藏，请重新选择");
    const agent = await c.agents.get(id);
    if (!agent) throw new Error("所选智能体不存在，请重新选择");
    roles.push(agent);
    let prompt = agent.systemPrompt;
    for (const field of agent.contextPlaceholders) prompt = prompt.replaceAll("{{" + field.key + "}}", field.defaultValue);
    const caps = agent.capabilities;
    instructions.push(["角色 " + agent.name, prompt,
      caps.disableTools ? "本轮不要使用内置工具。" : caps.enabledTools.length && "仅使用这些内置工具或其等价工具：" + caps.enabledTools.join("、"),
      caps.disableSkills ? "本轮不要使用技能。" : caps.enabledSkills.length && "仅使用这些技能：" + caps.enabledSkills.join("、"),
      agent.maxIterations > 0 && "最多执行 " + agent.maxIterations + " 轮，达到上限时汇报进度并停止。",
    ].filter(Boolean).join("\n"));
  }
  if (command) {
    const meta = (await c.call("listSkills", []) as (SkillMeta & { enabled?: boolean; prompt?: string })[]).find(s => s.name === command);
    if (meta) {
      if (meta.enabled === false || (config.enabledSkills && !config.enabledSkills.includes(command))
        || roles.some(a => a.capabilities.disableSkills || a.capabilities.enabledSkills.length && !a.capabilities.enabledSkills.includes(command)))
        throw new Error("当前设置或所选智能体未启用该技能");
      const copy = importedSkill(c.baseDir, command);
      const file = existsSync(copy) ? copy : meta.filePath;
      const prompt = meta.prompt || (file && existsSync(file) ? (await new SkillLoader().loadFromFile(file)).prompt : "");
      if (prompt) instructions.push(["技能 " + command, file && existsSync(file) && "技能目录：" + dirname(file), prompt].filter(Boolean).join("\n"));
    }
  }
  return instructions.length ? ["以下角色与技能仅用于本条消息，后续消息不自动沿用。", ...instructions, "本次请求", input].join("\n\n") : input;
}
