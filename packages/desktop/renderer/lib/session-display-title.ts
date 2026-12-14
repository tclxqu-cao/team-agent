import {
  PROMPT_FILES_HEADING, PROMPT_FILES_SAFETY, PROMPT_REQUEST_HEADING,
} from "../../../core/src/domain/session/PromptAttachment";

export function sessionDisplayTitle(title: string): string {
  if (!title.startsWith(PROMPT_FILES_HEADING)) return title;
  const safety = title.indexOf(PROMPT_FILES_SAFETY, PROMPT_FILES_HEADING.length);
  if (safety < 0) return title;

  const request = title.slice(safety + PROMPT_FILES_SAFETY.length).trimStart();
  return request.startsWith(PROMPT_REQUEST_HEADING)
    ? request.slice(PROMPT_REQUEST_HEADING.length).trim().replace(/\s+/g, " ") || "附件会话"
    : "附件会话";
}
