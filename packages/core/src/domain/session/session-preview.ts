import type { MessagePresentation } from "../model/entities.js";
import { PROMPT_FILES_HEADING, PROMPT_REQUEST_HEADING } from "./PromptAttachment.js";
import { parsePersistedQuestionReplies } from "./QuestionReply.js";

const NATIVE_TURN_PREFIX = "以下角色与技能仅用于本条消息，后续消息不自动沿用。\n\n";
const REQUEST_BOUNDARY = "\n\n本次请求\n\n";

const MEMORY_REFERENCE_OPEN = "[AgentRoam historical reference]";

/** Native history can retain the complete prompt that the broker sent to the model. */
export function splitMemoryReference(input: string): { content: string; reference?: string } {
  const text = input.trimStart();
  if (!text.startsWith(MEMORY_REFERENCE_OPEN)) return { content: input };
  const start = MEMORY_REFERENCE_OPEN.length;
  const tail = text.slice(start);
  if (!/^\r?\n/.test(tail)) return { content: input };
  const boundary = /\r?\n\[\/AgentRoam historical reference\]\r?\n\r?\n/.exec(tail);
  if (!boundary) return { content: input };
  const reference = tail.slice(0, boundary.index).trim();
  const content = tail.slice(boundary.index + boundary[0].length);
  return { content, ...(reference ? { reference } : {}) };
}

export function separateMemoryReference<T extends {
  role: string; content: string; presentation?: MessagePresentation;
}>(message: T): T {
  if (message.role !== "user" || message.presentation?.memoryReference) return message;
  const projected = splitMemoryReference(message.content);
  const raw = message.presentation?.rawContent;
  const projectedRaw = raw === undefined ? undefined : splitMemoryReference(raw);
  const reference = projected.reference ?? projectedRaw?.reference;
  if (!reference) return message;
  return { ...message, content: projected.content, presentation: {
    ...message.presentation,
    ...(projectedRaw ? { rawContent: projectedRaw.content } : {}),
    memoryReference: reference,
  } };
}

/** Invert the gateway's nativeTurnInput for display without changing the stored prompt. */
export function parseNativeTurnInput(input: string): { content: string; agentName?: string } | undefined {
  if (!input.startsWith(NATIVE_TURN_PREFIX)) return;
  const start = NATIVE_TURN_PREFIX.length;
  const boundary = input.indexOf(REQUEST_BOUNDARY, start);
  if (boundary < 0) return;
  const instructions = input.slice(start, boundary);
  const skill = /(?:^|\n\n)技能 ([^\s/]+)\n/u.exec(instructions);
  const roles = instructions.slice(0, skill?.index);
  if (roles && !roles.startsWith("角色 ")) return;
  const names = Array.from(roles.matchAll(/(?:^|\n\n)角色 ([^\n]+)/gu), match => match[1]);
  if (!names.length && !skill) return;

  // Skill documentation and the request itself may also quote the heading.
  const marker = skill ? input.indexOf(REQUEST_BOUNDARY + "/" + skill[1], boundary) : boundary;
  if (marker < 0) return;
  const content = input.slice(marker + REQUEST_BOUNDARY.length);
  if (!content.trim() || (skill && /^\/([^\s/]+)(?:\s|$)/u.exec(content)?.[1] !== skill[1])) return;
  return { content, agentName: names.join(", ") || undefined };
}

/** Titles and indexed previews from older clients may have been flattened or clipped. */
export function memoryReferencePreview(input: string): string | undefined {
  const text = input.trimStart();
  if (!text.startsWith(MEMORY_REFERENCE_OPEN)) {
    if (text.endsWith("…") && text.length > 13 && MEMORY_REFERENCE_OPEN.startsWith(text.slice(0, -1))) return "";
    return;
  }
  const projected = splitMemoryReference(input);
  if (projected.content !== input) return projected.content;
  const end = text.indexOf("[/AgentRoam historical reference]", MEMORY_REFERENCE_OPEN.length);
  return end < 0 ? "" : text.slice(end + "[/AgentRoam historical reference]".length).trimStart();
}

/** Recover the request without exposing staged files, skill instructions or reply metadata. */
export function sessionUserText(input: string): string {
  let text = (memoryReferencePreview(input) ?? input).trim();
  const browserContext = text.startsWith('<in-app-browser-context source="ambient-ui-state">');
  if (text.startsWith(PROMPT_FILES_HEADING) || browserContext) {
    const end = browserContext ? text.indexOf("</in-app-browser-context>") : 0;
    const start = end < 0 ? -1 : text.indexOf(PROMPT_REQUEST_HEADING, end);
    text = start < 0 ? "" : text.slice(start + PROMPT_REQUEST_HEADING.length).trim();
    if (!text) return browserContext ? "" : "[附件]";
  }
  // A clipped prompt may lack the request. Never preview the instructions.
  if (text.startsWith(NATIVE_TURN_PREFIX)) return parseNativeTurnInput(text)?.content.trim() ?? "";
  if (text.startsWith("<send_user_message_question_reply>")) {
    return parsePersistedQuestionReplies(text).map(reply => reply.answer).join(" ");
  }
  return text;
}

/** Use the same single-line preview for local sends and indexed history. */
export function sessionPreviewText(input: string): string {
  const text = sessionUserText(input);
  const chars = Array.from(text.slice(0, 256).replace(/\s+/gu, " "));
  return chars.length > 120 ? chars.slice(0, 119).join("") + "…" : chars.join("");
}
