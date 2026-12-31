import { describe, expect, it } from "vitest";
import { WorkspaceRequests } from "./workspace-requests";

describe("workspace reads", () => {
  it("isolates pagination, child lists and independent directories", () => {
    const reads = new WorkspaceRequests();
    const first = reads.begin("sessions:a");
    const child = reads.begin("children:a");
    const other = reads.begin("sessions:b");
    const current = reads.begin("sessions:a");
    expect([first(), current(), child(), other()]).toEqual([false, true, true, true]);
    reads.invalidateSessions("a");
    expect([current(), child(), other()]).toEqual([false, true, true]);
    expect(reads.begin("sessions:a")()).toBe(true);
    expect(current()).toBe(false);
  });

  it("discards late errors and cleanup across agent changes including a return to the same project", async () => {
    const reads = new WorkspaceRequests();
    const old = reads.begin("sessions:same");
    const directory = reads.begin("directories");
    const child = reads.begin("children:old");
    const scroll = reads.begin("scroll");
    const state = { loading: true, error: "" };
    const pending = Promise.reject(new Error("offline"))
      .catch(error => { if (old()) state.error = error.message; })
      .finally(() => { if (old()) state.loading = false; });
    reads.reset();
    reads.begin("sessions:same");
    reads.reset();
    const current = reads.begin("sessions:same");
    await pending;
    expect(state).toEqual({ loading: true, error: "" });
    expect([old(), directory(), child(), scroll(), current()]).toEqual([false, false, false, false, true]);
  });
});
