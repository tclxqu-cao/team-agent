import { composerSkillName, PLUGIN_SKILL, preferComposerSkillName, type ComposerSkillLabel, type ComposerSkillOption } from "./composer-skill-labels";

export function indexComposerSkills(options: readonly ComposerSkillOption[]) {
  const skills = new Map<string, ComposerSkillOption>();
  for (const option of options) {
    const existing = skills.get(option.name);
    if (!existing) skills.set(option.name, option);
    else skills.set(option.name, { ...existing, displayName: preferComposerSkillName(existing.displayName, option.displayName) });
  }
  return skills;
}

export type MessageSkills = {
  slash: ReadonlyMap<string, ComposerSkillOption>;
  dollar: ReadonlyMap<string, ComposerSkillOption>;
};

const BUILT_INS = new Set(["goal", "compact", "loop", "review", "plan", "model", "reasoning", "permissions", "attach"]);

// History stores the original prompt, without the composer's selection offsets.
// Only consider complete tokens outside code examples.
function* skillCommands(text: string) {
  if (!text.includes("/") && !text.includes("$")) return;
  for (const match of text.matchAll(/```[\s\S]*?(?:```|$)|`[^`\n]*`|(?:^|\s)([/$]([-\p{L}\p{N}_.:]+))(?=\s|$)/gu)) {
    const [, command, name] = match;
    if (!command || (command[0] === "/" && BUILT_INS.has(name))) continue;
    yield { start: match.index + match[0].length - command.length, command, name };
  }
}

export function hasMessageSkillCommand(text: string) {
  return !skillCommands(text).next().done;
}

export function messageSkillLabels(text: string, skills: MessageSkills): ComposerSkillLabel[] {
  const labels: ComposerSkillLabel[] = [];
  for (const { start, command, name } of skillCommands(text)) {
    const skill = (command[0] === "/" ? skills.slash : skills.dollar).get(name);
    // Keep old plugin prompts readable even when the plugin is no longer installed.
    if (!skill && !PLUGIN_SKILL.test(name)) continue;
    labels.push({ start, command, label: composerSkillName(skill ?? { name, description: "" }) });
  }
  return labels;
}
