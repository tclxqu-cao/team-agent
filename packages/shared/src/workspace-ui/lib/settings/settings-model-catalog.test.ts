import { describe, expect, it, vi } from "vitest";
import { NATIVE_AGENT_TYPES } from "@agent/core/browser";
import { loadSettingsCatalogs, mergeModelRows } from "./settings-model-catalog";

describe("settings model catalogs", () => {
  it("queries every registered native runtime, publishes early, and ignores late responses after unmount", async () => {
    let finish!: () => void;
    const delayed = new Promise<void>(resolve => { finish = resolve; });
    const load = vi.fn(async (type: string) => {
      if (type === "opencode") await delayed;
      if (type === "agy") throw new Error("unavailable");
      return { models: type === "codex" ? [{ id: "test" }] : [] };
    });
    const update = vi.fn();
    const stop = loadSettingsCatalogs(load, update);
    await new Promise(resolve => setImmediate(resolve));
    expect(load.mock.calls.map(([type]) => type)).toEqual(NATIVE_AGENT_TYPES);
    expect(update).toHaveBeenCalledWith("codex", expect.objectContaining({ status: "ready" }));
    expect(update).toHaveBeenCalledWith("agy", expect.objectContaining({ status: "error" }));
    expect(update).toHaveBeenCalledWith("copilot", expect.objectContaining({ status: "empty" }));
    stop();
    update.mockClear();
    finish();
    await new Promise(resolve => setImmediate(resolve));
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps providers distinct, merges exact native IDs and does not invent runtime support", () => {
    const rows = mergeModelRows([{ id: "same", providerID: "a" }, { id: "same", providerID: "b" }, { id: "c/model" }],
      [{ id: "a/same", configuredDefault: true }, { id: "model", providerID: "c" }, { id: "file" }, { id: "file", name: "File" }]);
    expect(rows.map(x => x.id)).toEqual(["a/same", "b/same", "c/model", "file"]);
    expect(rows[0].configuredDefault).toBe(true);
    expect(rows[1].configuredDefault).toBeUndefined();
    expect(rows[3]).toMatchObject({ label: "File", runtime: false });
  });
});
