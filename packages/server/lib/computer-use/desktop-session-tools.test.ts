import { describe, expect, it, vi } from "vitest";
import { DesktopSessionTool } from "./desktop-session-tools";

describe("desktop session tools", () => {
  it("executes explicit lock and unlock with no credentials in arguments or results", async () => {
    const command = vi.fn(async (action: string) => ({ locked: action === "lock" }));
    const ctx = { signal: new AbortController().signal } as any;
    const lock = new DesktopSessionTool("lock", command);
    const unlock = new DesktopSessionTool("unlock", command);
    expect(lock.name).toBe("desktop_lock");
    expect(await lock.execute({}, ctx)).toMatchObject({ content: '{"locked":true}' });
    expect(await unlock.execute({}, ctx)).toMatchObject({ content: '{"locked":false}' });
    expect(lock.description).toContain("Do not call computer.observe");
    expect(command).toHaveBeenCalledTimes(2);
    expect((await unlock.execute({password:"fixture-secret"}, ctx)).isError).toBe(true);
    expect(command).toHaveBeenCalledTimes(2);
  });
  it("rejects unconfirmed state and redacts errors", async () => {
    const ctx = { signal: new AbortController().signal } as any;
    const tool = new DesktopSessionTool("lock", async () => ({ locked: false }));
    expect((await tool.execute({}, ctx)).isError).toBe(true);
    const failed = new DesktopSessionTool("unlock", async () => {throw new Error("fixture-secret")});
    expect(JSON.stringify(await failed.execute({},ctx))).not.toContain("fixture-secret");
  });
});
