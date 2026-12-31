import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { PROMPT_FILES_HEADING, PROMPT_FILES_SAFETY, PROMPT_REQUEST_HEADING, readPromptAttachments } from "@agent/core";
import { materializePromptFile } from "./prompt-uploads.js";
import type { RuntimeRunOptions } from "../types.js";

export interface StagedPromptFiles {
  directory: string;
  references: string[];
  paths: string[];
  prompt(input: string): string;
  cleanup(): Promise<void>;
}

/** Stage uploaded files where a CLI agent's own file tools can read them. */
export async function stagePromptFiles(
  value: RuntimeRunOptions["attachments"],
  label: string,
): Promise<StagedPromptFiles | null> {
  const attachments = readPromptAttachments(value);
  if (!attachments?.length) return null;

  const storageRoot = join(homedir(), ".agentroam", "agentroam-files", label);
  await mkdir(storageRoot, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(storageRoot, "turn-"));
  try {
    const references: string[] = [];
    const paths: string[] = [];
    for (const [index, file] of attachments.entries()) {
      const extension = extname(file.name);
      const safeExtension = /^\.[a-z\d]{1,16}$/i.test(extension) ? extension : "";
      const path = join(directory, `file-${index + 1}${safeExtension}`);
      await materializePromptFile(file, path);
      paths.push(path);
      references.push(`- ${JSON.stringify(file.name)}: ${JSON.stringify(path)}`);
    }
    return {
      directory,
      references,
      paths,
      prompt: (input: string) => promptWithFiles(input, references),
      cleanup: () => rm(directory, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export function promptWithFiles(input: string, references: readonly string[] | undefined): string {
  if (!references?.length) return input;
  return [
    `${PROMPT_FILES_HEADING}\n${references.join("\n")}`,
    PROMPT_FILES_SAFETY,
    `${PROMPT_REQUEST_HEADING}\n${input.trim() || "请查看附件。"}`,
  ].join("\n\n");
}

export function filePromptParts(input: string, staged: StagedPromptFiles | null): Array<{ type: "text"; text: string }> {
  if (!staged) return [{ type: "text" as const, text: input }];
  const parts: Array<{ type: "text"; text: string }> = staged.references.map(
    reference => ({ type: "text" as const, text: reference }),
  );
  parts.push({ type: "text", text: `${PROMPT_FILES_SAFETY}\n\n${PROMPT_REQUEST_HEADING}\n${input.trim() || "请查看附件。"}` });
  return parts;
}

/** CA consumes local paths with an empty legacy data field, never a raw upload ID. */
export async function stageCaFiles(attachments: NonNullable<RuntimeRunOptions["attachments"]>) {
  const staged = await stagePromptFiles(attachments, "customer-agent");
  if (!staged) return [];
  return attachments.map(({ name, mimeType }, index) => ({
    name, mimeType, data: "", localPath: staged.paths[index],
  }));
}
