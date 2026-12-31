import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckpointAwareToolExecutor, InMemoryFileCheckpointJournal } from "../checkpoints.js";
import { ApplyPatchTool } from "./files/ApplyPatchTool.js";
import { BashTool } from "./execution/BashTool.js";
import { WebFetchTool } from "./web/WebFetchTool.js";
import { WriteFileTool } from "./files/WriteFileTool.js";

describe("built-in tool failure recovery", () => {
  let directory: string;
  const context = () => ({ workingDirectory: directory, sessionId: "test" });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "ca-tool-recovery-"));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  });

  it("writes a new file under missing parent directories", async () => {
    const result = await new WriteFileTool().execute({
      file_path: join(directory, "domain/memory/scopes.ts"), content: "export {};",
    }, context());
    expect(result.isError).toBeUndefined();
    await expect(readFile(join(directory, "domain/memory/scopes.ts"), "utf8")).resolves.toBe("export {};");
  });

  it("applies and undoes a Git diff relative to the tool working directory", async () => {
    const file = join(directory, "scopes.ts");
    await writeFile(file, "before\n");
    const tool = new ApplyPatchTool();
    const journal = new InMemoryFileCheckpointJournal();
    const executor = new CheckpointAwareToolExecutor({
      execute: (_name, args, ctx) => tool.execute(args, ctx),
      validate: () => true,
    }, journal);
    journal.beginBatch();
    const patch = "--- a/scopes.ts\n+++ b/scopes.ts\n@@ -1 +1 @@\n-before\n+after\n";
    expect((await executor.execute("apply_patch", { patch }, context())).isError).toBeUndefined();
    await expect(readFile(file, "utf8")).resolves.toBe("after\n");
    await expect(journal.undoLastBatch()).resolves.toEqual([file]);
    await expect(readFile(file, "utf8")).resolves.toBe("before\n");
  });

  it("explains why a bare @@ hunk fails before touching the file", async () => {
    const file = join(directory, "scopes.ts");
    await writeFile(file, "before\n");
    const patch = "--- a/scopes.ts\n+++ b/scopes.ts\n@@\n-before\n+after\n*** End Patch";
    const result = await new ApplyPatchTool().execute({ patch }, context());
    expect(result).toMatchObject({ isError: true, content: expect.stringContaining("numbered unified diff header") });
    await expect(readFile(file, "utf8")).resolves.toBe("before\n");
  });

  it("applies a zero-context insertion at its declared position", async () => {
    const file = join(directory, "scopes.ts");
    await writeFile(file, "first\nlast\n");
    const patch = "--- a/scopes.ts\n+++ b/scopes.ts\n@@ -1,0 +2 @@\n+inserted\n";
    expect((await new ApplyPatchTool().execute({ patch }, context())).isError).toBeUndefined();
    await expect(readFile(file, "utf8")).resolves.toBe("first\ninserted\nlast\n");
  });

  it("keeps partial standard output and exit status when a command fails", async () => {
    const result = await new BashTool().execute({
      command: "printf 'partial output'; printf 'problem' >&2; exit 1",
    }, context());
    expect(result.isError).toBe(true);
    expect(result.content).toBe("Command exited with status 1\nstdout:\npartial output\nstderr:\nproblem");
  });

  it("cancels a background shell when its run is aborted and scopes job control to the owner", async () => {
    const controller = new AbortController();
    const bash = new BashTool();
    const script = join(directory, "background.cjs");
    await writeFile(script, "setTimeout(() => {}, 15000);");
    const owner = { ...context(), signal: controller.signal };
    const started = await bash.execute({
      command: `"${process.execPath}" "${script}"`, background: true,
    }, owner);
    const job_id = started.metadata?.jobId;
    try {
      expect(started.metadata?.status).toBe("running");
      expect((await bash.execute({ action: "cancel", job_id }, { ...owner, sessionId: "other" })).isError).toBe(true);
      expect((await bash.execute({ action: "status", job_id }, owner)).metadata?.status).toBe("running");
      controller.abort();
      await vi.waitFor(() => {
        expect(bash.hasNewResults(owner.sessionId, controller.signal)).toBe(true);
      });
      expect(bash.takeResults(owner.sessionId, controller.signal)[0]?.metadata?.status).toBe("cancelled");
    } finally {
      await bash.closeRun(owner.sessionId, controller.signal);
    }
  });

  it("retries one web timeout with a fresh signal", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new DOMException("deadline exceeded", "TimeoutError"))
      .mockResolvedValueOnce(new Response("<p>Fetched</p>"));
    vi.stubGlobal("fetch", fetch);
    const result = await new WebFetchTool().execute({ url: "https://example.test", prompt: "Read" }, context());
    expect(result).toMatchObject({ content: expect.stringContaining("Fetched") });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][1]?.signal).not.toBe(fetch.mock.calls[1][1]?.signal);
  });

  it("stops retrying when the run is cancelled", async () => {
    const controller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      controller.abort();
      throw controller.signal.reason;
    });
    vi.stubGlobal("fetch", fetch);
    const result = await new WebFetchTool().execute({ url: "https://example.test", prompt: "Read" }, {
      ...context(), signal: controller.signal,
    });
    expect(result).toMatchObject({ isError: true, content: "Web fetch cancelled" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
