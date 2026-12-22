import { PROMPT_FILES_HEADING, PROMPT_REQUEST_HEADING } from "./PromptAttachment.js";
import { parsePersistedQuestionReplies } from "./QuestionReply.js";

const NATIVE_TURN_PREFIX = "以下角色与技能仅用于本条消息，后续消息不自动沿用。\n\n";
const REQUEST_BOUNDARY = "\n\n本次请求\n\n";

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

/** Recover the request without exposing staged files, skill instructions or reply metadata. */
export function sessionUserText(input: string): string {
  let text = input.trim();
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
