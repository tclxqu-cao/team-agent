import { z } from "zod";
import type { ITool, ToolContext, ToolResult } from '@agent/core';
import { writePaths } from '@agent/core';
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";

interface Hunk {
  oldStart: number;
  oldLines: string[];
  newLines: string[];
}

interface FilePatch {
  newPath: string;
  hunks: Hunk[];
}

function parsePatch(patch: string): FilePatch[] {
  const files: FilePatch[] = [];
  let currentFile: FilePatch | null = null;
  let currentHunk: (Hunk & { oldCount: number; newCount: number }) | undefined;

  for (const line of patch.split("\n")) {
    if (currentHunk) {
      if (line === "\\ No newline at end of file") continue;
      const prefix = line[0];
      if (prefix !== " " && prefix !== "-" && prefix !== "+") {
        throw new Error("Patch hunk line counts do not match its @@ header.");
      }
      if (prefix !== "+") currentHunk.oldLines.push(line.slice(1));
      if (prefix !== "-") currentHunk.newLines.push(line.slice(1));
      const { oldCount, newCount, oldLines, newLines } = currentHunk;
      if (oldLines.length > oldCount || newLines.length > newCount) {
        throw new Error("Patch hunk line counts do not match its @@ header.");
      }
      if (oldLines.length === oldCount && newLines.length === newCount) currentHunk = undefined;
    } else if (line.startsWith("--- ")) {
      currentFile = { newPath: "", hunks: [] };
    } else if (line.startsWith("+++ ") && currentFile && !currentFile.newPath) {
      const [path] = writePaths("apply_patch", { patch: line });
      if (!path) throw new Error("Patch destination is missing or unsupported. Deletions are unsupported.");
      currentFile.newPath = path;
      files.push(currentFile);
    } else if (line.startsWith("@@")) {
      const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (!m) throw new Error("Invalid patch hunk header. Use a numbered unified diff header such as @@ -12,3 +12,4 @@, or use str_replace for a single edit.");
      if (!currentFile?.newPath) throw new Error("Patch hunk is missing its --- and +++ file headers.");
      const oldCount = Number(m[2] ?? 1);
      const newCount = Number(m[4] ?? 1);
      if (oldCount === 0 && newCount === 0) continue;
      currentHunk = { oldStart: Number(m[1]), oldLines: [], newLines: [], oldCount, newCount };
      currentFile.hunks.push(currentHunk);
    } else if (currentFile?.hunks.length && /^[ +\-]/.test(line)) {
      throw new Error("Patch hunk contains more lines than declared in its @@ header.");
    }
  }

  if (currentHunk) throw new Error("Patch hunk line counts do not match its @@ header.");
  return files.filter(file => file.hunks.length > 0);
}

function seekSequence(lines: string[], pattern: string[], startIdx: number, isEof: boolean): number | null {
  for (let i = startIdx; i <= lines.length - pattern.length; i++) {
    let match = true;
    for (let j = 0; j < pattern.length; j++) {
      if (lines[i + j] !== pattern[j]) {
        match = false;
        break;
      }
    }
    if (match) return i;
  }
  // Try an end-of-file search: allow the pattern to match past the last line
  if (isEof && startIdx <= lines.length) {
    for (let i = Math.max(startIdx, lines.length - pattern.length); i <= lines.length; i++) {
      let match = true;
      for (let j = 0; j < pattern.length; j++) {
        const actual = i + j < lines.length ? lines[i + j] : "";
        if (actual !== pattern[j]) {
          match = false;
          break;
        }
      }
      if (match) return i;
    }
  }
  return null;
}

function computeReplacements(
  originalLines: string[],
  hunks: Hunk[],
  filePath: string,
): Array<{ startIdx: number; oldLen: number; newLines: string[] }> {
  const replacements: Array<{ startIdx: number; oldLen: number; newLines: string[] }> = [];

  for (const hunk of hunks) {
    if (hunk.oldLines.length === 0) {
      // A zero-length old range names the line immediately before the insertion.
      if (hunk.oldStart > originalLines.length) throw new Error(`Patch insertion is outside ${filePath}`);
      replacements.push({ startIdx: hunk.oldStart, oldLen: 0, newLines: hunk.newLines });
      continue;
    }
    // Try to locate the old lines in the file
    // If hunk has context (oldLines[0] is a context line from the diff), we
    // use seekSequence to skip to that context first
    let pattern = hunk.oldLines;
    let newSlice = hunk.newLines;

    // The hunk starts at oldStart (1-based). Try that position first
    const preferredStart = Math.max(0, hunk.oldStart - 1);
    let found = seekSequence(originalLines, pattern, preferredStart, false);

    // Fallback: if not found and the pattern ends with empty string (EOF sentinel),
    // retry without it
    if (found === null && pattern.length > 0 && pattern[pattern.length - 1] === "") {
      const trimmedPattern = pattern.slice(0, -1);
      let trimmedNew = newSlice;
      if (newSlice.length > 0 && newSlice[newSlice.length - 1] === "") {
        trimmedNew = newSlice.slice(0, -1);
      }
      found = seekSequence(originalLines, trimmedPattern, preferredStart, true);
      if (found !== null) {
        pattern = trimmedPattern;
        newSlice = trimmedNew;
      }
    }

    if (found === null) {
      // Try from the start of the file as a last resort
      found = seekSequence(originalLines, pattern, 0, true);
    }

    if (found === null) {
      throw new Error(`Failed to find expected lines in ${filePath}:\n${hunk.oldLines.join("\n")}`);
    }
    replacements.push({ startIdx: found, oldLen: pattern.length, newLines: newSlice });
  }

  // Sort by start index ascending (will apply in reverse)
  replacements.sort((a, b) => a.startIdx - b.startIdx);
  return replacements;
}

function applyReplacements(
  lines: string[],
  replacements: Array<{ startIdx: number; oldLen: number; newLines: string[] }>,
): string[] {
  // Apply in reverse order so earlier replacements don't shift positions
  for (let i = replacements.length - 1; i >= 0; i--) {
    const { startIdx, oldLen, newLines: newSlice } = replacements[i];

    // Remove old lines
    lines.splice(startIdx, oldLen);

    // Insert new lines
    for (let j = 0; j < newSlice.length; j++) {
      lines.splice(startIdx + j, 0, newSlice[j]);
    }
  }

  return lines;
}

/**
 * Apply a unified diff / patch to one or more files.
 *
 * Based on Codex's `apply_patch` mechanism:
 * - Line-based exact matching (not arbitrary string matching)
 * - Supports multiple hunks per file and multiple files per patch
 * - Applies replacements in reverse order to preserve line numbering
 * - Uses context lines for positioning
 */
export class ApplyPatchTool implements ITool {
  readonly name = "apply_patch";
  readonly description = `Apply a unified diff / patch to files.

Takes a patch in unified diff format (like \`git diff\` output) and applies
it using line-based exact matching. For each hunk, the tool validates that
the old lines exist exactly in the file before replacing them.

Use this for multi-hunk or multi-file edits. For a single simple edit,
str_replace may be simpler.

Format:
  --- a/file.ts
  +++ b/file.ts
  @@ -1,3 +1,3 @@
   context line
  -old line
  +new line
   context line`;

  readonly schema = z.object({
    patch: z.string().describe("The unified diff / patch to apply"),
  });

  readonly parameters = {
    type: "object",
    properties: {
      patch: { type: "string", description: "The unified diff / patch to apply" },
    },
    required: ["patch"],
  };

  async execute(
    params: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const parsed = this.schema.safeParse(params);
    if (!parsed.success) {
      return { toolCallId: "", content: `Invalid parameters: ${parsed.error.message}`, isError: true };
    }

    const { patch } = parsed.data;

    try {
      const files = parsePatch(patch);
      if (files.length === 0) {
        return { toolCallId: "", content: "No unified diff hunks found. Use --- and +++ file headers with numbered @@ ranges, or use str_replace for a single edit.", isError: true };
      }

      const results: string[] = [];
      const errors: string[] = [];

      for (const file of files) {
        const filePath = resolve(ctx.workingDirectory, file.newPath);

        let originalLines: string[];
        try {
          const content = await readFile(filePath, "utf-8");
          originalLines = content.split("\n");
          // Remove trailing empty element from final newline
          if (originalLines.length > 0 && originalLines[originalLines.length - 1] === "") {
            originalLines.pop();
          }
        } catch (err) {
          // File doesn't exist yet; treat as empty for creation case
          if (file.hunks.every((h) => h.oldLines.length === 0)) {
            originalLines = [];
          } else {
            errors.push(`File not found: ${filePath}`);
            continue;
          }
        }

        const replacements = computeReplacements(originalLines, file.hunks, filePath);
        const newLines = applyReplacements([...originalLines], replacements);

        // Ensure trailing newline
        let newContent = newLines.join("\n");
        if (!newContent.endsWith("\n")) {
          newContent += "\n";
        }

        await mkdir(dirname(filePath), { recursive: true });
        await writeFile(filePath, newContent, "utf-8");

        const hunkCount = file.hunks.length;
        results.push(`${filePath} (${hunkCount} hunk${hunkCount !== 1 ? "s" : ""})`);
      }

      if (results.length === 0) {
        return {
          toolCallId: "",
          content: errors.join("\n"),
          isError: true,
        };
      }

      let output = "Applied patch to:\n" + results.join("\n");
      if (errors.length > 0) {
        output += "\n\nErrors:\n" + errors.join("\n");
      }
      return { toolCallId: "", content: output };
    } catch (err) {
      return {
        toolCallId: "",
        content: err instanceof Error ? err.message : "Failed to apply patch",
        isError: true,
      };
    }
  }
}
