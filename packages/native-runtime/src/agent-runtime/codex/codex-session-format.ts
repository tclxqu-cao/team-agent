export function parseExplicitSkillInvocation(input: string): { name: string; rest: string } | null {
  const match = input.trim().match(/^([/$])([\p{L}\p{N}_-]+)(?:\s+([\s\S]*))?$/u);
  if (!match || (match[1] === "/" && ["goal", "compact", "loop"].includes(match[2].toLowerCase()))) return null;
  return { name: match[2], rest: match[3]?.trim() ?? "" };
}

export function codexSkillPrompt({ name, rest }: NonNullable<ReturnType<typeof parseExplicitSkillInvocation>>): string {
  return rest ? `$${name} ${rest}` : `$${name}`;
}

export function codexTraceHistoryId(
  turnId: string,
  kind: "agent" | "reasoning" | "tool-call" | "tool-result",
  itemId: unknown,
): string | undefined {
  return typeof itemId === "string" && itemId
    ? `codex-trace:${turnId}:${kind}:${itemId}`
    : undefined;
}
