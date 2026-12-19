import type { ChatMessage } from "../../stores/agentStore";

export interface CodexAnnotation {
  id?: string;
  text: string;
  annotation?: string | null;
}

export interface AnnotationScope {
  items: CodexAnnotation[];
  byId: ReadonlyMap<string, CodexAnnotation>;
  request?: string;
}

function readAnnotations(raw: string) {
  if (!raw.trimStart().startsWith("# Response annotations:")) return;
  const match = /^<response-annotations>\r?\n([\s\S]*?)\r?\n<\/response-annotations>[ \t]*$/m.exec(raw);
  if (!match) return;
  try {
    const items: unknown = JSON.parse(match[1]);
    if (!Array.isArray(items) || !items.length || !items.every(item =>
      item && typeof item.text === "string" && (item.id == null || typeof item.id === "string")
      && (item.annotation == null || typeof item.annotation === "string"))) return;
    const rest = raw.slice(match.index + match[0].length).trim();
    const request = rest.replace(/^## My request(?: for Codex)?:\s*/, "");
    return { items: items as CodexAnnotation[], request };
  } catch {
    return;
  }
}

/** Position-only references belong to the current request. IDs may cite earlier requests. */
export function codexAnnotationScopes(messages: readonly ChatMessage[]) {
  const scopes = new Map<string, AnnotationScope>();
  let scope: AnnotationScope | undefined;
  for (const message of messages) {
    if (message.isQueued || message.isCompactionSummary) continue;
    if (message.role === "user" && !message.askUser) {
      const parsed = readAnnotations(message.presentation?.rawContent ?? message.content);
      if (parsed) {
        const byId = new Map(scope?.byId);
        for (const item of parsed.items) if (item.id) byId.set(item.id, item);
        scope = { ...parsed, byId };
        scopes.set(message.id, scope);
      } else if (scope && !message.isSteered) {
        scope = { items: [], byId: scope.byId };
      }
    } else if (scope) {
      scopes.set(message.id, scope);
    }
  }
  return scopes;
}
