import { isArtifactLine, isWebMediaUrl } from "@agent/core/browser";
import { isInlineImageDataUrl, messageMediaKind } from "./message-media";

export type MarkdownLinkToken =
  | { type: "text"; value: string }
  | { type: "link"; label: string; href: string }
  | { type: "artifact"; label: string; path: string; line?: number; purpose?: "source"; raw: string };

export type RichInlineToken = MarkdownLinkToken
  | { type: "code"; value: string }
  | { type: "inline-image"; label: string; src: string; raw: string };

const MARKDOWN_LINK_PATTERN = /!?\[([^\]\n]+)\]\((https?:\/\/[^\s)]+|[ \t]*(?:file:\/\/|~\/|\/|[A-Za-z]:[\\/])[^)\n]+|[^():\n]+\.[a-z0-9]{1,10}(?:(?:#L|:)[\dL:-]+)?)\)/gi;
const INLINE_IMAGE_PATTERN = /!\[([^\]\r\n]*)\][ \t]*\([ \t]*(data:[^\s)]+)[ \t]*\)/gi;
const WRAPPED_INLINE_IMAGE_PATTERN = /(!\[[^\]\r\n]*\])[ \t]*\r?\n[ \t]*\([ \t]*(data:[^\s)]+)[ \t]*\)/gi;
const INLINE_CODE_PATTERN = /`([^`\n]+)`/g;
export function normalizeMessageLinks(text: string): string {
  let fenced = false;
  return text.split(/(^[ \t]*```[^\n]*(?:\n|$))/m).map((part) => {
    if (/^[ \t]*```/.test(part)) { fenced = !fenced; return part; }
    if (fenced) return part;
    return part.replace(/(!?\[[^\]\n]+\])\(<\s*((?:https?:\/\/|file:\/\/|~\/|\/|[A-Za-z]:[\\/])[^<>\r\n]+?)\s*>\)/gi, "$1($2)")
      .replace(WRAPPED_INLINE_IMAGE_PATTERN, (raw, marker: string, src: string) =>
        isInlineImageDataUrl(src) ? `${marker}(${src})` : raw);
  }).join("");
}
const BARE_ARTIFACT_PATTERN = /https?:\/\/[^\s`<>"'()[\]，。；！？]+|(?:~\/|\/|[A-Za-z]:[\\/])[^\s`<>"'()[\]，。；！？]*\.[A-Za-z0-9]{1,10}(?::[1-9]\d*(?:[:\-][1-9]\d*)?|#L[1-9]\d*(?:-L?[1-9]\d*)?)?/gi;
const CODEX_FILE_CITATION_PATTERN = /:codex-file-citation\{([^}\n]*)\}/g;
const CODEX_FILE_CITATION_ATTRIBUTE_PATTERN = /([A-Za-z][\w-]*)="([^"\n]*)"/g;
const CODEX_FILE_CITATION_ATTRIBUTES = new Set(["path", "purpose", "artifact_kind", "sheet", "range"]);
const CODEX_VISUALIZE_PATTERN = /\uE200visualize\uE202([^\uE201\n]+)\uE201/g;

type InlineLinkMatch = {
  kind: "markdown" | "citation" | "visualize" | "code" | "bare" | "inline-image";
  match: RegExpMatchArray;
};

type ArtifactTarget = { path: string; line?: number; purpose?: "source" };
type InlineMode = "markdown" | "rich";

function parseArtifactTarget(target: string, mode: "absolute" | InlineMode = "absolute"): ArtifactTarget | null {
  const lineMatch = target.match(/^(.*?)(?::([1-9]\d*)(?:[:\-][1-9]\d*)?|#L([1-9]\d*)(?:-L?[1-9]\d*)?)$/i);
  const path = lineMatch?.[1] ?? target;
  if (/[?#\0\r\n]/.test(path)) return null;
  if (!/^(?:\/|~\/|[A-Za-z]:[\\/])/.test(path)) {
    if (mode === "absolute" || path.includes(":") || path.startsWith("\\")
      || path.split(/[\\/]/).includes("..") || !/\.[a-z0-9]{1,10}$/i.test(path)) return null;
    // Only rich chat can resolve workspace references. Keep them out of the deliverables list.
    if (!lineMatch && !messageMediaKind(path)) return mode === "rich" ? { path, purpose: "source" } : null;
  }
  if (!lineMatch) return { path };
  const line = Number(lineMatch[2] ?? lineMatch[3]);
  return isArtifactLine(line) ? { path, line } : null;
}

function parseMarkdownArtifactTarget(target: string, mode: InlineMode): ArtifactTarget | null {
  if (!/^file:\/\//i.test(target)) return parseArtifactTarget(target, mode);

  // Convert local file URLs to paths before handing them to the file workspace.
  // An authority other than localhost could refer to a remote share.
  if (!/^file:\/\/(?:localhost)?\/(?!\/)/i.test(target) || /[\\?\x00-\x1f\x7f]/.test(target)) return null;
  try {
    const url = new URL(target);
    if (/%(?:2f|5c)/i.test(url.pathname)) return null;
    const path = decodeURIComponent(url.pathname).replace(/^\/(?=[A-Za-z]:\/)/, "");
    if (path === "/" || path.startsWith("//") || /[#?\x00-\x1f\x7f]/.test(path)) return null;
    return parseArtifactTarget(path + url.hash);
  } catch {
    return null;
  }
}

function parseCodexFileCitation(attributesSource: string): { path: string; label: string; purpose?: "source" } | null {
  const attributes: Record<string, string> = {};
  for (const match of attributesSource.matchAll(CODEX_FILE_CITATION_ATTRIBUTE_PATTERN)) {
    const name = match[1];
    if (!CODEX_FILE_CITATION_ATTRIBUTES.has(name) || attributes[name] !== undefined) return null;
    attributes[name] = match[2];
  }
  if (attributesSource.replace(CODEX_FILE_CITATION_ATTRIBUTE_PATTERN, "").trim()) return null;
  const artifact = parseArtifactTarget(attributes.path ?? "");
  if (!artifact || artifact.line !== undefined) return null;
  const { sheet, range, purpose } = attributes;
  let label = artifact.path.split(/[\\/]/).at(-1) || artifact.path;
  if (sheet !== undefined || range !== undefined) {
    if (attributes.artifact_kind !== "workbook" || !sheet?.trim() || !range?.trim()) return null;
    label = `${label} · ${sheet}!${range}`;
  }
  return { path: artifact.path, label, ...(purpose === "source" ? { purpose } : {}) };
}

function parseCodexVisualize(payloadSource: string): { path: string; label: string } | null {
  try {
    const payload: unknown = JSON.parse(payloadSource);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const { path, title, mode } = payload as Record<string, unknown>;
    if (typeof path !== "string" || (title !== undefined && typeof title !== "string")) return null;
    if (mode !== undefined && typeof mode !== "string") return null;
    const artifact = parseArtifactTarget(path);
    if (!artifact || artifact.line !== undefined) return null;
    const label = title?.trim()
      || artifact.path.slice(artifact.path.lastIndexOf("/") + 1)
      || artifact.path;
    return { path: artifact.path, label };
  } catch {
    return null;
  }
}

function parseInlineTokens(text: string, mode: "markdown"): MarkdownLinkToken[];
function parseInlineTokens(text: string, mode: "rich"): RichInlineToken[];
function parseInlineTokens(text: string, mode: InlineMode): RichInlineToken[] {
  const tokens: RichInlineToken[] = [];
  let cursor = 0;
  const matches: InlineLinkMatch[] = [
    ...[...text.matchAll(MARKDOWN_LINK_PATTERN)].map((match) => ({ kind: "markdown" as const, match })),
    ...[...text.matchAll(CODEX_FILE_CITATION_PATTERN)].map((match) => ({ kind: "citation" as const, match })),
    ...[...text.matchAll(CODEX_VISUALIZE_PATTERN)].map((match) => ({ kind: "visualize" as const, match })),
    ...(mode === "rich"
      ? [
        ...[...text.matchAll(INLINE_CODE_PATTERN)].map((match) => ({ kind: "code" as const, match })),
        ...[...text.matchAll(INLINE_IMAGE_PATTERN)].map((match) => ({ kind: "inline-image" as const, match })),
      ]
      : []),
    ...(mode === "rich"
      ? [...text.matchAll(BARE_ARTIFACT_PATTERN)]
        .filter((match) => /^https?:\/\//i.test(match[0]) || !/[\w:/\\]/.test(text[(match.index ?? 0) - 1] ?? ""))
        .map((match) => ({ kind: "bare" as const, match }))
      : []),
  ].sort((left, right) => (left.match.index ?? 0) - (right.match.index ?? 0));

  for (const candidate of matches) {
    const { match } = candidate;
    const index = match.index ?? 0;
    if (index < cursor) continue;
    if (index > cursor) {
      tokens.push({ type: "text", value: text.slice(cursor, index) });
    }
    if (candidate.kind === "inline-image") {
      const [, label, src] = match;
      tokens.push(isInlineImageDataUrl(src) ? { type: "inline-image", label, src, raw: match[0] } : { type: "text", value: match[0] });
      cursor = index + match[0].length;
      continue;
    }
    if (candidate.kind === "code") {
      const value = match[1];
      const artifact = /\.[A-Za-z0-9]{1,10}(?::[1-9]\d*(?:[:\-][1-9]\d*)?|#L[1-9]\d*(?:-L?[1-9]\d*)?)?$/i.test(value)
        ? parseArtifactTarget(value) : null;
      tokens.push(artifact || isWebMediaUrl(value)
        ? { type: "artifact", label: value, path: artifact?.path ?? value, ...(artifact?.line ? { line: artifact.line } : {}), raw: match[0] }
        : { type: "code", value });
      cursor = index + match[0].length;
      continue;
    }
    if (candidate.kind === "bare") {
      const value = match[0];
      const artifact = parseArtifactTarget(value);
      tokens.push(artifact || isWebMediaUrl(value)
        ? { type: "artifact", label: value, path: artifact?.path ?? value, ...(artifact?.line ? { line: artifact.line } : {}), raw: value }
        : /^https?:\/\//i.test(value)
          ? { type: "link", label: value, href: value }
          : { type: "text", value });
      cursor = index + value.length;
      continue;
    }
    if (candidate.kind === "citation") {
      const artifact = parseCodexFileCitation(match[1]);
      tokens.push(artifact ? {
        type: "artifact",
        ...artifact,
        raw: match[0],
      } : { type: "text", value: match[0] });
      cursor = index + match[0].length;
      continue;
    }
    if (candidate.kind === "visualize") {
      const artifact = parseCodexVisualize(match[1]);
      tokens.push(artifact ? {
        type: "artifact",
        label: artifact.label,
        path: artifact.path,
        raw: match[0],
      } : { type: "text", value: match[0] });
      cursor = index + match[0].length;
      continue;
    }
    const target = match[2];
    if (isWebMediaUrl(target)) {
      tokens.push({ type: "artifact", label: match[1], path: target, raw: match[0] });
    } else if (/^https?:\/\//i.test(target)) {
      tokens.push({ type: "link", label: match[1], href: target });
    } else {
      const artifact = parseMarkdownArtifactTarget(target.trim(), mode);
      if (artifact) {
        tokens.push({
          type: "artifact",
          label: match[1],
          ...artifact,
          raw: match[0],
        });
      } else {
        tokens.push({ type: "text", value: match[0] });
      }
    }
    cursor = index + match[0].length;
  }

  if (cursor < text.length) {
    tokens.push({ type: "text", value: text.slice(cursor) });
  }

  return tokens.length > 0 ? tokens : [{ type: "text", value: text }];
}

export function parseMarkdownLinks(text: string): MarkdownLinkToken[] {
  return parseInlineTokens(text, "markdown");
}

export function parseRichInlineTokens(text: string): RichInlineToken[] {
  return parseInlineTokens(text, "rich");
}
