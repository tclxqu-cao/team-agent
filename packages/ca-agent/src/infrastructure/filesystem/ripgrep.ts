import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export type RipgrepRunner = (
  args: string[],
  options: { cwd: string; signal: AbortSignal; maxBuffer: number },
) => Promise<CommandResult>;

export interface RipgrepSearchOptions {
  runner?: RipgrepRunner;
  cwd: string;
  pattern: string;
  signal: AbortSignal;
  maxResults: number;
  hidden?: boolean;
  recursive?: boolean;
  include?: string;
  extraArgs?: string[];
  file?: string;
  literal?: boolean;
  caseSensitive?: boolean;
}

export interface RipgrepMatch {
  path: string;
  line: number;
  text: string;
  matchIndex: number;
  submatchCount: number;
}

const MAX_SEARCH_BYTES = 32 * 1024 * 1024;
const MAX_LINE_CHARS = 2_000;
const MAX_SUBMATCHES = 100;

const defaultRunner: RipgrepRunner = (args, options) => exec("rg", args, {
  cwd: options.cwd,
  signal: options.signal,
  maxBuffer: options.maxBuffer,
  windowsHide: true,
});

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

function rawText(value: JsonValue | undefined): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  if (typeof value.text === "string") return value.text;
  if (typeof value.bytes === "string") return Buffer.from(value.bytes, "base64").toString("utf8");
  return "";
}

function preview(text: string, byteOffset: number): { text: string; matchIndex: number } {
  if (text.length <= MAX_LINE_CHARS) return { text, matchIndex: byteOffset };
  const encoded = new TextEncoder().encode(text);
  const clamped = Math.max(0, Math.min(byteOffset, encoded.length));
  const rawBytes = Buffer.from(text, "utf8");
  let start = 0;
  let startBytes = 0;
  if (clamped > MAX_LINE_CHARS / 2) {
    const prefixEnd = clamped - Math.floor(MAX_LINE_CHARS / 2);
    const prefix = rawBytes.subarray(0, prefixEnd).toString("utf8");
    start = prefix.length;
    startBytes = Buffer.byteLength(prefix);
  }
  if (rawBytes.subarray(startBytes).length > MAX_LINE_CHARS) {
    const window = rawBytes.subarray(startBytes, startBytes + MAX_LINE_CHARS).toString("utf8");
    start += window.length;
    startBytes += Buffer.byteLength(window);
  }
  if (text.length - start > MAX_LINE_CHARS) start = text.length - MAX_LINE_CHARS;
  startBytes = Buffer.byteLength(text.slice(0, start));
  const end = Math.min(text.length, start + MAX_LINE_CHARS);
  const slice = text.slice(start, end);
  return {
    text: `${start > 0 ? "…" : ""}${slice}${end < text.length ? "…" : ""}`,
    matchIndex: Math.max(0, clamped - startBytes),
  };
}

export async function ripgrepGrep(options: RipgrepSearchOptions): Promise<RipgrepMatch[] | undefined> {
  const runner = options.runner ?? defaultRunner;
  const args = [
    "--no-config",
    "--json",
    "--hidden",
    "--no-messages",
    ...(options.recursive === false ? ["--maxdepth", "0"] : []),
    ...(options.literal ? ["--fixed-strings"] : []),
    ...(options.caseSensitive ? [] : ["--ignore-case"]),
    ...(options.include ? [`--glob=${options.include}`] : []),
    ...(options.extraArgs ?? []),
    "--glob=!**/.git/**",
    "--",
    options.pattern,
    options.file ?? ".",
  ];

  let stdout: string;
  try {
    ({ stdout } = await runner(args, {
      cwd: options.cwd,
      signal: options.signal,
      maxBuffer: MAX_SEARCH_BYTES,
    }));
  } catch (error) {
    const failure = error as Error & { code?: string; stderr?: string };
    if (failure.code === "ENOENT") return undefined;
    if (options.signal.aborted) throw error;
    const code = typeof failure.code === "number" ? failure.code : undefined;
    if (code !== 1 && code !== 2) throw error;
    stdout = "";
  }

  const matches: RipgrepMatch[] = [];
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    let record: JsonValue;
    try {
      record = JSON.parse(line) as JsonValue;
    } catch {
      continue;
    }
    if (!record || typeof record !== "object" || Array.isArray(record) || record.type !== "match") continue;
    const data = record.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    const submatches = Array.isArray(data.submatches) ? data.submatches.slice(0, MAX_SUBMATCHES) : [];
    const first = submatches[0];
    const byteOffset = first && typeof first === "object" && !Array.isArray(first) && typeof first.start === "number"
      ? first.start : 0;
    const rawLine = rawText(data.lines);
    const shown = preview(rawLine, byteOffset);
    matches.push({
      path: rawText(data.path).replace(/^\.\//, ""),
      line: typeof data.line_number === "number" ? data.line_number : 0,
      text: shown.text,
      matchIndex: shown.matchIndex,
      submatchCount: Array.isArray(data.submatches) ? data.submatches.length : 0,
    });
    if (matches.length >= options.maxResults) return matches;
  }
  return matches;
}

export interface RipgrepFileResult {
  files: string[];
  truncated: boolean;
}

export async function ripgrepFiles(
  options: RipgrepSearchOptions & { matchesPath?: (path: string) => boolean },
): Promise<RipgrepFileResult | undefined> {
  const runner = options.runner ?? defaultRunner;
  const args = [
    "--no-config",
    "--files",
    ...(options.hidden ? ["--hidden"] : []),
    ...(options.recursive === false ? ["--maxdepth", "0"] : []),
    ...(options.include ? [`--glob=${options.include}`] : []),
    "--glob=!**/.git/**",
    ".",
  ];

  let stdout: string;
  try {
    ({ stdout } = await runner(args, {
      cwd: options.cwd,
      signal: options.signal,
      maxBuffer: MAX_SEARCH_BYTES,
    }));
  } catch (error) {
    const failure = error as Error & { code?: string };
    if (failure.code === "ENOENT") return undefined;
    if (options.signal.aborted) throw error;
    const code = typeof failure.code === "number" ? failure.code : undefined;
    if (code !== 1 && code !== 2) throw error;
    stdout = "";
  }

  const files = stdout.split("\n").filter(Boolean).map(file => file.replace(/^\.\//, ""));
  const matches = options.matchesPath ? files.filter(options.matchesPath) : files;
  return { files: matches.slice(0, options.maxResults), truncated: matches.length > options.maxResults };
}
