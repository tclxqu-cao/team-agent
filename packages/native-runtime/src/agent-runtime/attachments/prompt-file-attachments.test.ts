import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROMPT_FILES_HEADING } from "@agent/core";
import { stagePromptFiles } from "./prompt-file-attachments.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});

describe("stagePromptFiles", () => {
  it("writes original bytes to a private file and references it by path", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentroam-prompt-files-"));
    roots.push(root);
    vi.stubEnv("HOME", root);
    const bytes = Buffer.from("secret,value\n42,ok\n");
    const staged = await stagePromptFiles([{
      name: "report.csv",
      mimeType: "text/csv",
      data: bytes.toString("base64"),
    }], "test-agent");
    expect(staged).not.toBeNull();
    const [reference] = staged!.references;
    const path = JSON.parse(reference!.slice(reference!.lastIndexOf(":") + 1).trim());
    expect(await readFile(path)).toEqual(bytes);
    expect(staged!.prompt("read it")).toContain(PROMPT_FILES_HEADING);
    expect(staged!.prompt("read it")).toContain("report.csv");
    expect(staged!.prompt("read it")).toContain("read it");
    await staged!.cleanup();
  });

  it("rejects malformed attachments through the shared core validator", async () => {
    await expect(stagePromptFiles([{ name: "../escape.csv", mimeType: "text/csv", data: "YQ==" }], "test-agent"))
      .rejects.toThrow("无效的文件附件");
  });
});
