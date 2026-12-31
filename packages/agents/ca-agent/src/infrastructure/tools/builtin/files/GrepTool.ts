import { z } from "zod";
import type { ITool, ToolContext, ToolResult } from '@agent/core';
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, resolve, relative } from "node:path";
import { createInterface } from "node:readline";
import { searchFiles } from "../../../filesystem/search-files.js";
import { ripgrepGrep, type RipgrepRunner } from "../../../filesystem/ripgrep.js";

const MAX_PREVIEW_CHARACTERS = 640;
const MAX_OUTPUT_BYTES = 32 * 1024;
const TRUNCATED_OUTPUT = "\n[Output truncated. Narrow the path or pattern for more detail.]";

function matchPreview(line: string, matchIndex: number): string {
  if (line.length <= MAX_PREVIEW_CHARACTERS) return line.trim();
  const start = Math.max(0, matchIndex - Math.floor(MAX_PREVIEW_CHARACTERS / 3));
  const end = start + MAX_PREVIEW_CHARACTERS;
  return (start ? "…" : "") + line.slice(start, end).trim() + (end < line.length ? "…" : "");
}

function filenameGlob(pattern: string): RegExp {
  let source = "^";
  for (const character of pattern) {
    if (character === "*") source += ".*";
    else if (character === "?") source += ".";
    else source += character.replace(/[\\^$.[\]{}()+|]/g, "\\$&");
  }
  return new RegExp(`${source}$`);
}

function includeMatches(filename: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    if (pattern.includes("*") || pattern.includes("?")) {
      return filenameGlob(pattern).test(filename);
    }
    const extension = pattern.startsWith(".") ? pattern : `.${pattern}`;
    return filename.endsWith(extension);
  });
}

export class GrepTool implements ITool {
  readonly name = "grep";
  readonly description = "Search project files with ripgrep semantics and Git ignore rules. Returns bounded match previews. Use a narrow path and include filter for precise matches.";
  readonly schema = z.object({
    pattern: z.string().describe("The search pattern (string or regex)"),
    path: z.string().optional().describe("File or directory to search in (defaults to working directory)"),
    recursive: z.boolean().optional().describe("Search recursively in directories (default: true)"),
    case_sensitive: z.boolean().optional().describe("Case-sensitive search (default: false)"),
    include: z.string().optional().describe("Comma-separated filename globs or extensions, e.g. '*.ts*' or '.ts,.js'"),
    max_results: z.number().optional().describe("Maximum number of matching lines to return (default: 50)"),
  });
  readonly parameters = this.schemaToParams();

  constructor(private readonly runner?: RipgrepRunner) {}

  async execute(
    params: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const parsed = this.schema.safeParse(params);
    if (!parsed.success) {
      return { toolCallId: "", content: `Invalid parameters: ${parsed.error.message}`, isError: true };
    }

    const {
      pattern,
      path: searchPath = ".",
      recursive = true,
      case_sensitive = false,
      include,
      max_results = 50,
    } = parsed.data;

    const absPath = resolve(ctx.workingDirectory, searchPath);
    const displayedPattern = pattern.length <= MAX_PREVIEW_CHARACTERS
      ? pattern : pattern.slice(0, MAX_PREVIEW_CHARACTERS) + "…";

    let regex: RegExp;
    try {
      regex = new RegExp(pattern, case_sensitive ? "g" : "gi");
    } catch {
      return { toolCallId: "", content: `Invalid regex pattern: ${displayedPattern}`, isError: true };
    }

    const includePatterns = include
      ? include.split(",").map((entry) => entry.trim()).filter(Boolean)
      : null;

    const results: string[] = [];
    // Reserve space for the match count, displayed pattern and truncation notice.
    let remainingBytes = MAX_OUTPUT_BYTES - Buffer.byteLength(displayedPattern + TRUNCATED_OUTPUT) - 64;
    let outputLimitReached = false;
    let previewTruncated = false;
    const timeout = AbortSignal.timeout(30_000);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
    const shouldStop = () => outputLimitReached || results.length >= max_results;

    const tryRipgrep = async (target: Awaited<ReturnType<typeof lstat>>) => {
      let includePattern: string | undefined;
      if (includePatterns?.length) {
        includePattern = includePatterns
          .map(pattern => pattern.startsWith(".") ? `*${pattern}` : pattern)
          .join("\0");
        includePattern = `--glob=${includePattern.replace(/\0/g, " --glob=")}`;
      }
      const matches = await ripgrepGrep({
        runner: this.runner,
        cwd: ctx.workingDirectory,
        pattern,
        signal,
        maxResults: max_results,
        literal: false,
        caseSensitive: case_sensitive,
        file: target.isFile() ? absPath : undefined,
        recursive,
        extraArgs: includePattern ? includePattern.split(" ") : [],
      });
      if (!matches) return false;
      for (const match of matches) {
        const entry = `${match.path}:${match.line}: ${matchPreview(match.text, match.matchIndex)}`;
        const size = Buffer.byteLength(entry) + 1;
        if (remainingBytes - size < 0) {
          outputLimitReached = true;
          break;
        }
        remainingBytes -= size;
        previewTruncated ||= match.submatchCount > 1 || match.text.endsWith("…");
        results.push(entry);
      }
      return true;
    };

    const searchFile = async (filePath: string) => {
      if (shouldStop()) return;
      const input = createReadStream(filePath, { encoding: "utf8", signal });
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        const relPath = relative(ctx.workingDirectory, filePath);
        let lineNumber = 0;
        for await (const line of lines) {
          lineNumber++;
          if (shouldStop() || signal.aborted) break;
          regex.lastIndex = 0;
          const match = regex.exec(line);
          if (!match) continue;
          const entry = `${relPath}:${lineNumber}: ${matchPreview(line, match.index)}`;
          remainingBytes -= Buffer.byteLength(entry) + 1;
          if (remainingBytes < 0) {
            outputLimitReached = true;
            break;
          }
          previewTruncated ||= line.length > MAX_PREVIEW_CHARACTERS;
          results.push(entry);
        }
      } catch {
        // skip unreadable files
      } finally {
        lines.close();
        input.destroy();
      }
    };

    try {
      const s = await lstat(absPath);
      if (s.isSymbolicLink()) throw new Error("Symbolic link search roots are not supported");
      let usedRipgrep = false;
      try {
        usedRipgrep = await tryRipgrep(s);
      } catch {
        usedRipgrep = false;
      }
      if (!usedRipgrep && s.isFile()) {
        await searchFile(absPath);
      } else if (!usedRipgrep) {
        for await (const file of searchFiles(absPath, { signal, recursive })) {
          if (shouldStop()) break;
          if (!includePatterns || includeMatches(basename(file), includePatterns)) await searchFile(file);
        }
      }

      if (signal.aborted) return { toolCallId: "", content: "Search stopped. Try narrowing the path or pattern.", isError: true };
      if (results.length === 0 && !outputLimitReached) {
        return { toolCallId: "", content: `No matches found for "${displayedPattern}"` };
      }

      const header = `Found ${results.length}${shouldStop() ? "+" : ""} match(es) for "${displayedPattern}":\n\n`;
      const notice = previewTruncated || outputLimitReached ? TRUNCATED_OUTPUT : "";
      return { toolCallId: "", content: header + results.join("\n") + notice };
    } catch (err) {
      return {
        toolCallId: "",
        content: err instanceof Error ? err.message : "Search failed",
        isError: true,
      };
    }
  }

  private schemaToParams(): Record<string, unknown> {
    return {
      type: "object",
      properties: {
        pattern: { type: "string", description: "The search pattern (string or regex)" },
        path: { type: "string", description: "File or directory to search in (defaults to working directory)" },
        recursive: { type: "boolean", description: "Search recursively in directories (default: true)" },
        case_sensitive: { type: "boolean", description: "Case-sensitive search (default: false)" },
        include: { type: "string", description: "Comma-separated filename globs or extensions, e.g. '*.ts*' or '.ts,.js'" },
        max_results: { type: "number", description: "Maximum number of matching lines to return (default: 50)" },
      },
      required: ["pattern"],
    };
  }
}
