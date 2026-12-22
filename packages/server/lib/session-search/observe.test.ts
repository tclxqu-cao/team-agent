import { afterEach, describe, expect, it, vi } from "vitest";
import { observeSessionSearchHistory, updateSessionPreview } from "./observe";

const workerKey = Symbol.for("agentroam.session-search.worker");
const previous = Reflect.get(globalThis, workerKey);
afterEach(() => {
  if (previous) Reflect.set(globalThis, workerKey, previous);
  else Reflect.deleteProperty(globalThis, workerKey);
});

describe("session preview updates", () => {
  it("sends only bounded user input and deletions, tolerating an unavailable index", () => {
    const postMessage = vi.fn();
    Reflect.set(globalThis, workerKey, { postMessage });
    updateSessionPreview("personal-agent", "private");
    updateSessionPreview("ordinary", "  ");
    updateSessionPreview("ordinary", "用户输入".repeat(256));
    updateSessionPreview("ordinary", null);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage.mock.calls[0][0].input).toHaveLength(512);
    expect(postMessage).toHaveBeenLastCalledWith({ type: "preview", sessionId: "ordinary", input: null });
    postMessage.mockImplementation(() => { throw new Error("worker closed"); });
    expect(() => updateSessionPreview("ordinary", "继续")).not.toThrow();
  });

  it("keeps historical windows searchable without letting them replace a newer preview", async () => {
    const postMessage = vi.fn();
    Reflect.set(globalThis, workerKey, { postMessage });
    observeSessionSearchHistory({ id: "one", agentType: "copilot", status: "completed",
      messages: [{ role: "user", content: "旧消息" }], history: { olderCursor: "before" } }, false);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ latest: false, complete: false }));
  });
});
