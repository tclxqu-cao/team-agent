import { describe, expect, it } from "vitest";
import { DocumentMemory, type MemoryDocuments } from "./documents.js";
import { extractThenDelete, MemoryService, type ExtractionReceipt, type TemporaryExtractionEngine } from "@agent/memory";

function provider() {
  const files = new Map<string, string>();
  const documents: MemoryDocuments = {
    async read(path) { return files.get(path) ?? null; },
    async write(path, text) { files.set(path, text); },
    async remove(path) { files.delete(path); },
    async list(prefix) { return [...files.keys()].filter(path => !prefix || path.startsWith(prefix + "/")); },
  };
  return { files, store: new DocumentMemory(documents) };
}

describe("shared memory provider routing", () => {
  const project = { scope: "project", scopeId: "/repo/project" } as const;
  const other = { scope: "project", scopeId: "/repo/other" } as const;
  const entry = { ...project, name: "mobile-style", description: "UI", type: "project" as const, content: "透明描边" };

  it("uses one body, updates the original provider, and scopes recall", async () => {
    const wiki = provider();
    const keyword = provider();
    const previous = new MemoryService({ primary: "keyword", recall: ["wiki"] }, { wiki: wiki.store, keyword: keyword.store });
    await previous.set(entry);
    const memory = new MemoryService({ primary: "wiki", recall: ["keyword"] }, { wiki: wiki.store, keyword: keyword.store });
    await memory.set({ ...entry, content: "沿用透明描边" });
    expect(wiki.files.size).toBe(0);
    expect(keyword.files.size).toBe(1);
    expect(await memory.search("透明描边", { scopes: [other] })).toEqual([]);
    expect((await memory.search("透明描边", { scopes: [project] }))[0]?.entry.content).toBe("沿用透明描边");
    await memory.set({ ...entry, name: "new-style" });
    expect(wiki.files.size).toBe(1);
    await memory.delete(entry.name, { scopes: [project] });
    expect(keyword.files.size).toBe(0);
  });

  it("resumes deletion without uploading or extracting the conversation again", async () => {
    const steps: string[] = [];
    let stopped = true;
    let checkpoint: ExtractionReceipt = { sessionId: "turn-1", stage: "created" };
    const engine: TemporaryExtractionEngine = {
      async create() { steps.push("create"); },
      async append(_, messages) {
        expect(messages.map(message => message.content)).toEqual(["first", "second", "third"]);
        steps.push("append");
      },
      async commit() { steps.push("commit"); return "task-1"; },
      async wait(taskId) { expect(taskId).toBe("task-1"); steps.push("wait"); },
      async remove() { steps.push("remove"); if (stopped) throw new Error("interrupted"); },
    };
    const persist = async (receipt: ExtractionReceipt) => { checkpoint = receipt; };
    await expect(extractThenDelete(engine, checkpoint, [
      { role: "user", content: "first" }, { role: "assistant", content: "second" }, { role: "user", content: "third" },
    ], persist)).rejects.toThrow("interrupted");
    expect(checkpoint.stage).toBe("deleting");
    stopped = false;
    await extractThenDelete(engine, checkpoint, [], persist);
    expect(checkpoint.stage).toBe("complete");
    expect(steps).toEqual(["create", "append", "commit", "wait", "remove", "remove"]);
    expect(JSON.stringify(checkpoint)).not.toContain("first");
  });
});
