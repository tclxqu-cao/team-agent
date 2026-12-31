import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexComposerPredictions, loadCodexComposerCatalog } from "./codex-composer.js";

describe("Codex composer", () => {
  it("uses runtime skills and reads workspace references without an app-server search", async () => {
    const request = vi.fn(async (method: string) => method === "skills/list"
      ? { data: [{ skills: [
          { name: "maintainer", path: "/repo/maintainer/SKILL.md", description: "Maintain this repo", enabled: true },
          { name: "review-changes", path: "/repo/review-changes/SKILL.md", description: "Review changes", interface: { displayName: " 审查变更 " } },
          { name: "disabled", path: "/repo/disabled/SKILL.md", description: "", enabled: false },
        ] }] }
      : Promise.reject(new Error("native file search timed out")));
    const client = { request } as never;
    await expect(loadCodexComposerCatalog(client, "/repo")).resolves.toEqual({
      skills: [
        { name: "maintainer", description: "Maintain this repo" },
        { name: "review-changes", description: "Review changes", displayName: "审查变更" },
      ],
      files: [],
    });
    const root = await mkdtemp(join(tmpdir(), "codex-composer-"));
    try {
      await mkdir(join(root, "src"));
      await writeFile(join(root, "README.md"), "# Test");
      await writeFile(join(root, "src", "main.ts"), "");
      await expect(loadCodexComposerCatalog(client, root, "")).resolves.toEqual({
        skills: [], files: ["README.md", "src/"],
      });
      await expect(loadCodexComposerCatalog(client, root, "main")).resolves.toEqual({
        skills: [], files: ["src/main.ts"],
      });
      await expect(loadCodexComposerCatalog(client, root, "src")).resolves.toMatchObject({
        files: expect.arrayContaining(["src/"]),
      });
      await expect(loadCodexComposerCatalog(client, root, "src/")).resolves.toEqual({
        skills: [], files: ["src/main.ts"],
      });
      await expect(loadCodexComposerCatalog(client, root, "../")).resolves.toEqual({ skills: [], files: [] });
      expect(request).toHaveBeenCalledTimes(1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("samples only the last completed turn and shares the result across views", async () => {
    const request = vi.fn().mockResolvedValue({ sourceTurnId: "turn", text: "  请跑一次回归测试。  " });
    const predictions = new CodexComposerPredictions({ request, onExit: () => () => {} });
    predictions.completed("thread", "turn");
    await expect(predictions.request("other", "turn")).resolves.toBeNull();
    await expect(predictions.request("thread", "other")).resolves.toBeNull();
    const one = predictions.request("thread", "turn");
    predictions.completed("thread", "turn");
    const two = predictions.request("thread", "turn");
    expect(await Promise.all([one, two])).toEqual(["请跑一次回归测试。", "请跑一次回归测试。"]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("thread/sample", expect.objectContaining({
      threadId: "thread", expectedTurnId: "turn", threadSource: "composer_predictions",
      turnTrigger: "composer_predictions", disableMcp: true, prompt: expect.any(String),
    }), expect.any(Number));
    predictions.clear("thread");
    await expect(predictions.request("thread", "turn")).resolves.toBeNull();
  });

  it.each([
    { sourceTurnId: "other", text: "stale" }, { sourceTurnId: "turn", text: null },
    { sourceTurnId: "turn", text: " " }, { sourceTurnId: "turn", text: "NO_SUGGESTION" },
    { sourceTurnId: "turn", text: "x".repeat(601) },
  ])("ignores stale or empty samples %#", async result => {
    const predictions = new CodexComposerPredictions({
      request: vi.fn().mockResolvedValue(result), onExit: () => () => {},
    });
    predictions.completed("thread", "turn");
    await expect(predictions.request("thread", "turn")).resolves.toBeNull();
  });

  it("drops late responses after a new turn and retries transient errors on the next turn", async () => {
    const request = vi.fn().mockResolvedValueOnce({ sourceTurnId: "old", text: "late" })
      .mockRejectedValueOnce(new Error("thread no longer loaded"))
      .mockResolvedValueOnce({ sourceTurnId: "new", text: "fresh" });
    const predictions = new CodexComposerPredictions({ request, onExit: () => () => {} });
    predictions.completed("thread", "old");
    const first = predictions.request("thread", "old");
    predictions.completed("thread", "next");
    await expect(first).resolves.toBeNull();
    await expect(predictions.request("thread", "next")).resolves.toBeNull();
    predictions.completed("thread", "new");
    await expect(predictions.request("thread", "new")).resolves.toBe("fresh");
  });

  it("disables missing sample support only for this connection", async () => {
    const request = vi.fn().mockRejectedValueOnce(new Error("method not found: thread/sample"))
      .mockResolvedValueOnce({ sourceTurnId: "new", text: "fresh" });
    let exit!: () => void;
    const predictions = new CodexComposerPredictions({
      request, onExit: listener => { exit = () => listener(new Error("closed"), null); return () => {}; },
    });
    predictions.completed("thread", "turn");
    await expect(predictions.request("thread", "turn")).resolves.toBeNull();
    predictions.completed("thread", "next");
    await expect(predictions.request("thread", "next")).resolves.toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    exit();
    predictions.completed("thread", "new");
    await expect(predictions.request("thread", "new")).resolves.toBe("fresh");
  });
});
