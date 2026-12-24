import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { superviseGateway } from "./gateway-supervisor.js";

function mockGateway() {
  return Object.assign(new EventEmitter(), { kill: vi.fn() }) as unknown as ChildProcess;
}

it("keeps the launcher running and reconnects its listeners only on a requested restart", async () => {
  const first = mockGateway();
  const second = mockGateway();
  const spawn = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
  const supervisor = superviseGateway(spawn);
  const detach = vi.fn();
  const connect = vi.fn(() => detach);
  supervisor.onProcess(connect);
  first.emit("message", { type: "agentroam:gateway-restart" });
  first.emit("exit", 0, null);

  expect(supervisor.process).toBe(second);
  expect(connect.mock.calls).toEqual([[first], [second]]);
  expect(detach).toHaveBeenCalledTimes(1);
  second.emit("exit", 1, null);
  await expect(supervisor.exited).resolves.toEqual({ code: 1, signal: null });
  expect(spawn).toHaveBeenCalledTimes(2);
});

it("honors explicit shutdown even when a restart has been requested", async () => {
  const child = mockGateway();
  const spawn = vi.fn(() => child);
  const supervisor = superviseGateway(spawn);
  child.emit("message", { type: "agentroam:gateway-restart" });
  supervisor.stopRestarting();
  child.emit("exit", 0, null);
  await supervisor.exited;
  expect(spawn).toHaveBeenCalledTimes(1);
});
