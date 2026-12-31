import {
  PROMPT_FILES_HEADING as CODEX_FILES_HEADING,
  PROMPT_FILES_SAFETY as CODEX_ATTACHMENT_SAFETY,
  PROMPT_REQUEST_HEADING as CODEX_REQUEST_HEADING,
} from "@agent/core";

const CODEX_BROWSER_CONTEXT_OPENING = '<in-app-browser-context source="ambient-ui-state">';
const CODEX_BROWSER_CONTEXT_CLOSING = "</in-app-browser-context>";

export function normalizeCodexUserText(text: string): { content: string; rawContent?: string } {
  const rawContent = text.trim();
  let requestSearchStart = -1;

  if (rawContent.startsWith(CODEX_FILES_HEADING)) {
    const filesDelimiter = `\n\n${CODEX_ATTACHMENT_SAFETY}\n\n${CODEX_REQUEST_HEADING}\n`;
    const filesBoundary = rawContent.indexOf(filesDelimiter, CODEX_FILES_HEADING.length);
    if (filesBoundary >= 0) {
      const content = rawContent.slice(filesBoundary + filesDelimiter.length).trim();
      if (content) return { content, rawContent };
    }
    const safetyIndex = rawContent.indexOf(CODEX_ATTACHMENT_SAFETY, CODEX_FILES_HEADING.length);
    if (safetyIndex < 0) return { content: rawContent };
    requestSearchStart = safetyIndex + CODEX_ATTACHMENT_SAFETY.length;
  } else if (rawContent.startsWith(CODEX_BROWSER_CONTEXT_OPENING)) {
    const closingIndex = rawContent.indexOf(
      CODEX_BROWSER_CONTEXT_CLOSING,
      CODEX_BROWSER_CONTEXT_OPENING.length,
    );
    if (closingIndex < 0) return { content: rawContent };
    requestSearchStart = closingIndex + CODEX_BROWSER_CONTEXT_CLOSING.length;
  } else {
    return { content: rawContent };
  }

  const requestIndex = rawContent.indexOf(CODEX_REQUEST_HEADING, requestSearchStart);
  if (requestIndex < 0) return { content: rawContent };

  const content = rawContent.slice(requestIndex + CODEX_REQUEST_HEADING.length).trim();
  if (!content) return { content: rawContent };
  return { content, rawContent };
}
