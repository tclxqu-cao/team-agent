import type { SkillDefinition } from "./entities.js";

export function readSkillDisplayName(value: string): string | undefined {
  const name = value.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  return name || undefined;
}

/** Read the skill fields shared by filesystem imports and browser drafts. */
export function parseSkillMarkdown(
  content: string,
  fallbackName: string,
): Pick<SkillDefinition, "name" | "displayName" | "description" | "triggers" | "prompt" | "tools"> {
  const lines = content.replace(/^\uFEFF/, "").split("\n");
  const frontmatterEnd = lines[0]?.trim() === "---"
    ? lines.findIndex((line, index) => index > 0 && line.trim() === "---")
    : -1;
  let name = fallbackName;
  let displayName: string | undefined;
  let description = "";
  const triggers: string[] = [];
  const tools: string[] = [];

  for (let index = 1; index < frontmatterEnd; index++) {
    const line = lines[index];
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    let value = line.slice(colon + 1).trim();
    if (value === ">" || value === "|") {
      const block: string[] = [];
      while (index + 1 < frontmatterEnd && /^\s|^$/.test(lines[index + 1])) {
        block.push(lines[++index].trim());
      }
      value = block.filter(Boolean).join(" ");
    }
    switch (key) {
      case "name": name = readSkillDisplayName(value) ?? fallbackName; break;
      case "display_name": displayName = readSkillDisplayName(value); break;
      case "description": description = value; break;
      case "triggers": triggers.push(...value.split(",").map(item => item.trim()).filter(Boolean)); break;
      case "tools": tools.push(...value.split(",").map(item => item.trim()).filter(Boolean)); break;
    }
  }

  return {
    name,
    ...(displayName ? { displayName } : {}),
    description,
    triggers: triggers.length ? triggers : [name.toLowerCase()],
    prompt: lines.slice(frontmatterEnd + 1).join("\n").trim(),
    tools,
  };
}
