import { z } from "zod";
import type { ITool, ToolContext, ToolResult } from '@agent/core';
import { resolve, relative, sep } from "node:path";
import { searchFiles } from "../../../filesystem/search-files.js";
import { ripgrepFiles, type RipgrepRunner } from "../../../filesystem/ripgrep.js";

/** Convert a glob pattern to a RegExp. Supports **, *, ?, {a,b}, and [abc]. */
function globToRegex(pattern: string): RegExp {
  let src = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // **  → matches any sequence including path separators
        src += ".*";
        i += 2;
        // skip optional trailing slash
        if (pattern[i] === "/") i++;
      } else {
        // *   → matches anything except /
        src += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      src += "[^/]";
      i++;
    } else if (ch === "{") {
      // {a,b,c} → (a|b|c)
      const end = pattern.indexOf("}", i);
      if (end === -1) {
        src += "\\{";
        i++;
      } else {
        const alts = pattern.slice(i + 1, end).split(",").map(globToRegexPart);
        src += `(?:${alts.join("|")})`;
        i = end + 1;
      }
    } else if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end > i + 1) {
        const characters = pattern.slice(i + 1, end).replaceAll("\\", "\\\\");
        src += `(?!/)[${characters}]`;
        i = end + 1;
      } else {
        src += "\\[";
        i++;
      }
    } else if ("[]*+.^$|()\\".includes(ch)) {
      src += "\\" + ch;
      i++;
    } else {
      src += ch;
      i++;
    }
  }
  return new RegExp(`^${src}$`);
}

function globToRegexPart(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, "[^/]*");
}

export class GlobTool implements ITool {
  readonly name = "glob";
  readonly description =
    "List files matching a glob pattern (e.g. **/*.ts, src/**/*.{ts,tsx}, *.md). " +
    "Returns matching paths relative to the search root. " +
    "Respects project ignore rules when searching a Git repository.";

  readonly schema = z.object({
    pattern: z.string().describe("Glob pattern, e.g. '**/*.ts', 'src/**/*.{ts,tsx}', '*.md'"),
    path: z.string().optional().describe("Directory to search in (default: working directory)"),
    max_results: z.number().int().positive().optional().describe("Maximum number of results to return (default: 200)"),
    include_hidden: z.boolean().optional().describe("Include hidden files/dirs starting with '.' (default: false)"),
  });

  readonly parameters = this.schemaToParams();

  constructor(private readonly runner?: RipgrepRunner) {}

  private schemaToParams(): Record<string, unknown> {
    const shape = (this.schema as z.ZodObject<z.ZodRawShape>).shape;
    const props: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(shape)) {
      const def = (val as z.ZodTypeAny)._def;
      const desc = def.description ?? "";
      const inner = def.innerType ?? val;
      const typeName: string = inner._def?.typeName ?? def.typeName ?? "";
      let type = "string";
      if (typeName === "ZodNumber") type = "number";
      else if (typeName === "ZodBoolean") type = "boolean";
      props[key] = { type, description: desc };
    }
    return {
      type: "object",
      properties: props,
      required: ["pattern"],
    };
  }

  async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const parsed = this.schema.safeParse(params);
    if (!parsed.success) {
      return { toolCallId: "", content: `Invalid parameters: ${parsed.error.message}`, isError: true };
    }

    const { pattern, path: searchPath = ".", max_results = 200, include_hidden = false } = parsed.data;
    const root = resolve(ctx.workingDirectory, searchPath);

    let regex: RegExp;
    try {
      regex = globToRegex(pattern);
    } catch {
      return { toolCallId: "", content: `Invalid glob pattern: ${pattern}`, isError: true };
    }

    const matchesPath = (path: string) => regex.test(path);
    const matches: string[] = [];
    const timeout = AbortSignal.timeout(30_000);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
    try {
      let result: Awaited<ReturnType<typeof ripgrepFiles>>;
      try {
        result = await ripgrepFiles({
          runner: this.runner,
          cwd: root,
          pattern,
          signal,
          maxResults: max_results,
          hidden: include_hidden,
          matchesPath,
        });
      } catch {
        result = undefined;
      }
      if (result) {
        matches.push(...result.files);
      } else {
        for await (const file of searchFiles(root, { signal, hidden: include_hidden })) {
          const relPath = relative(root, file).split(sep).join("/");
          if (matchesPath(relPath)) matches.push(relPath);
          if (matches.length >= max_results) break;
        }
      }
    } catch (error) {
      if (!signal.aborted && (error as NodeJS.ErrnoException).code !== "ENOENT") {
        return { toolCallId: "", content: error instanceof Error ? error.message : "Search failed", isError: true };
      }
    }
    const timedOut = timeout.aborted;

    if (matches.length === 0) {
      const hint = timedOut
        ? ` (timed out after 30s — try narrowing the 'path' to a smaller directory)`
        : "";
      return { toolCallId: "", content: `No files found matching pattern '${pattern}' in ${searchPath}${hint}` };
    }

    const lines = matches.sort();
    const truncated = lines.length >= max_results ? `\n(results truncated at ${max_results})` : "";
    const timeoutNote = timedOut ? `\n(walk timed out after 30s — results may be incomplete; try narrowing 'path')` : "";
    return {
      toolCallId: "",
      content: lines.join("\n") + truncated + timeoutNote,
    };
  }
}
