export interface ComposerSkillOption {
  name: string;
  description: string;
  displayName?: string;
}

export type ComposerReferenceKind = "file" | "folder" | "image";

export interface ComposerSkillLabel {
  start: number;
  command: string;
  label: string;
  referenceKind?: ComposerReferenceKind;
}

export const SKILL_ICON_SPACE = "\u3000\u00a0";
// All horizontal space is part of the textarea's display string so the
// mirror and native caret use the same glyph widths.
const REFERENCE_ICON_SPACE = "\u00a0".repeat(7);
const REFERENCE_REMOVE_SPACE = "\u00a0".repeat(6);
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico|tiff?|heic|heif)$/i;

export function composerReferenceKind(path: string): ComposerReferenceKind {
  if (path.endsWith("/")) return "folder";
  return IMAGE_PATH.test(path) ? "image" : "file";
}

export function composerReferenceLabel(path: string, start: number): ComposerSkillLabel {
  const ticks = "`".repeat(1 + Math.max(0, ...(path.match(/`+/g) ?? []).map(run => run.length)));
  const name = path.length > 38 && path.replace(/\/$/, "").includes("/")
    ? "…/" + (path.replace(/\/$/, "").split("/").at(-1) ?? path) + (path.endsWith("/") ? "/" : "")
    : path;
  const characters = Array.from(name);
  const label = characters.length > 38 ? characters.slice(0, 23).join("") + "…" + characters.slice(-13).join("") : name;
  return { start, command: ticks + path + ticks, label, referenceKind: composerReferenceKind(path) };
}

export function sourceComposerLabel({ start, command, label, referenceKind }: ComposerSkillLabel): ComposerSkillLabel {
  return { start, command, label, ...(referenceKind ? { referenceKind } : {}) };
}

const HAN = /\p{Script=Han}/u;
export const PLUGIN_SKILL = /^app-[a-f0-9]{32}:([-\p{L}\p{N}_.]+)$/u;

export function composerSkillName(skill: ComposerSkillOption): string {
  const displayName = typeof skill.displayName === "string" ? skill.displayName.trim().replace(/\s+/g, " ") : "";
  if (displayName && HAN.test(displayName)) return displayName;
  const name = PLUGIN_SKILL.exec(skill.name)?.[1] ?? skill.name;
  if (HAN.test(name)) return name;
  return displayName || name.replace(/[-_]+/g, " ").replace(/\b[a-z]/g, letter => letter.toUpperCase());
}

export function preferComposerSkillName(existing?: string, incoming?: string): string | undefined {
  return incoming && (!existing || (!HAN.test(existing) && HAN.test(incoming))) ? incoming : existing;
}

export function projectComposerSkills(input: string, labels: readonly ComposerSkillLabel[]) {
  let value = "";
  let cursor = 0;
  const tokens = [];
  for (const label of labels) {
    if (label.start < cursor || !input.startsWith(label.command, label.start)) continue;
    const end = label.start + label.command.length;
    // Keep the label tied to a complete command when the draft changes externally.
    if ((label.start > 0 && /\S/.test(input[label.start - 1])) || /\S/.test(input[end] ?? "")) continue;
    value += input.slice(cursor, label.start);
    const displayStart = value.length;
    value += label.referenceKind
      ? Array.from(REFERENCE_ICON_SPACE + label.label.replaceAll(" ", "\u00a0") + REFERENCE_REMOVE_SPACE).join("\u2060")
      : SKILL_ICON_SPACE + label.label;
    tokens.push({ ...label, displayStart, displayEnd: value.length });
    cursor = end;
  }
  return { value: value + input.slice(cursor), text: input, tokens };
}

export type ComposerSkillProjection = ReturnType<typeof projectComposerSkills>;

export function composerSourceOffset(projection: ComposerSkillProjection, offset: number, end = false): number {
  let adjustment = 0;
  for (const token of projection.tokens) {
    if (offset <= token.displayStart) break;
    if (offset < token.displayEnd) return token.start + (end ? token.command.length : 0);
    adjustment += token.command.length - (token.displayEnd - token.displayStart);
  }
  return offset + adjustment;
}

export function composerDisplayOffset(projection: ComposerSkillProjection, offset: number): number {
  let adjustment = 0;
  for (const token of projection.tokens) {
    if (offset <= token.start) break;
    if (offset < token.start + token.command.length) return token.displayEnd;
    adjustment += token.displayEnd - token.displayStart - token.command.length;
  }
  return offset + adjustment;
}

export function updateComposerSkillText(
  projection: ComposerSkillProjection,
  nextDisplay: string,
  selectionStart: number,
  selectionEnd = selectionStart,
) {
  const { value: previous, tokens } = projection;
  if (previous === nextDisplay) return {
    text: projection.text,
    labels: tokens.map(sourceComposerLabel),
    caret: composerSourceOffset(projection, selectionStart),
    selectionEnd: composerSourceOffset(projection, selectionEnd, selectionEnd !== selectionStart),
  };
  let start = 0;
  while (start < selectionStart && start < previous.length && previous[start] === nextDisplay[start]) start++;
  let oldEnd = previous.length;
  let newEnd = nextDisplay.length;
  while (oldEnd > start && newEnd > Math.max(selectionEnd, start)
      && previous[oldEnd - 1] === nextDisplay[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }

  // Native edits intersecting a displayed skill replace the entire skill.
  const inputStart = start;
  const inputEnd = oldEnd;
  for (const token of tokens) {
    if (token.displayStart < inputEnd && token.displayEnd > inputStart) {
      start = Math.min(start, token.displayStart);
      oldEnd = Math.max(oldEnd, token.displayEnd);
    }
  }
  const inserted = nextDisplay.slice(inputStart, newEnd);
  const delta = inserted.length - (oldEnd - start);
  const display = previous.slice(0, start) + inserted + previous.slice(oldEnd);
  const remaining = tokens.flatMap(token => {
    if (token.displayEnd <= start) return [token];
    if (token.displayStart >= oldEnd) return [{ ...token, displayStart: token.displayStart + delta, displayEnd: token.displayEnd + delta }];
    return [];
  });
  const { text, labels } = replaceDisplaySkills(display, remaining);
  const editedProjection = { value: display, text, tokens: remaining.map((token, index) => ({ ...token, start: labels[index].start })) };
  const selectionShift = inputStart - start;
  const caret = composerSourceOffset(editedProjection, Math.max(0, selectionStart - selectionShift));
  return {
    text,
    labels: projectComposerSkills(text, labels).tokens.map(sourceComposerLabel),
    caret,
    selectionEnd: composerSourceOffset(editedProjection, Math.max(0, selectionEnd - selectionShift), selectionEnd !== selectionStart),
  };
}

function replaceDisplaySkills(display: string, tokens: ComposerSkillProjection["tokens"]) {
  let text = "";
  let cursor = 0;
  const labels: ComposerSkillLabel[] = [];
  for (const token of tokens) {
    text += display.slice(cursor, token.displayStart);
    labels.push({ ...sourceComposerLabel(token), start: text.length });
    text += token.command;
    cursor = token.displayEnd;
  }
  return { text: text + display.slice(cursor), labels };
}
