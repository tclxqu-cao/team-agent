import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import {
  PROMPT_FILES_HEADING as CODEX_FILES_HEADING,
  PROMPT_FILES_SAFETY as CODEX_ATTACHMENT_SAFETY,
  PROMPT_REQUEST_HEADING as CODEX_REQUEST_HEADING,
  readPromptAttachments,
} from "@agent/core";
import { materializePromptFile } from "../../attachments/prompt-uploads.js";
import { type ParsedImageDataUrl } from "../../attachments/image-input.js";
import type { RuntimeRunOptions } from "../../types.js";

export async function persistCodexImages(
  images: readonly ParsedImageDataUrl[],
  storageRoot: string,
): Promise<{
  directory: string;
  inputs: Array<{ type: "localImage"; path: string }>;
}> {
  await mkdir(storageRoot, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(storageRoot, "customer-agent-codex-images-"));
  try {
    const inputs: Array<{ type: "localImage"; path: string }> = [];
    for (const [index, image] of images.entries()) {
      const path = join(directory, `image-${index + 1}.${image.extension}`);
      await writeFile(path, image.bytes, { mode: 0o600 });
      inputs.push({ type: "localImage", path });
    }
    return { directory, inputs };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function persistCodexFiles(value: RuntimeRunOptions["attachments"], codexHome: string) {
  const attachments = readPromptAttachments(value);
  if (!attachments?.length) return null;

  const storageRoot = join(codexHome, "agentroam-files");
  await mkdir(storageRoot, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(storageRoot, "customer-agent-codex-files-"));
  try {
    const references: string[] = [];
    for (const [index, file] of attachments.entries()) {
      const extension = extname(file.name);
      // Keep the extension for file readers. Use a generated basename so an
      // uploaded name cannot address a special file or collide on disk.
      const path = join(directory, `file-${index + 1}${/^\.[a-z\d]{1,16}$/i.test(extension) ? extension : ""}`);
      await materializePromptFile(file, path);
      references.push(`- ${JSON.stringify(file.name)}: ${JSON.stringify(path)}`);
    }
    return { directory, references };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export function codexPromptWithFiles(input: string, references?: string[]): string {
  if (!references?.length) return input;
  return [
    `${CODEX_FILES_HEADING}\n${references.join("\n")}`,
    CODEX_ATTACHMENT_SAFETY,
    `${CODEX_REQUEST_HEADING}\n${input.trim() || "请查看附件。"}`,
  ].join("\n\n");
}
