import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchScheduledTodos, validateExecutionTarget } from "./scheduled-todo-runner";

const { runtime, execution, services } = vi.hoisted(() => {
  const runtime = {
    messageSnapshot: vi.fn(), setPermissionMode: vi.fn(), setNativePermissionPreset: vi.fn(), enqueueMessage: vi.fn(),
  };
  const task = { id: "task", activeExecutionId: "occurrence", controlRevision: 1, status: "pending" };
  const execution = { id: "occurrence", sessionId: "bound", taskId: task.id, controlRevision: 1,
    target: { agentType: "codex", permissionMode: "bypassPermissions" } };
  const services = {
    executions: { pending: () => [execution] }, todos: { get: () => ({ task }) }, uow: { run: vi.fn() },
  };
  return { runtime, execution, services };
});
vi.mock("./todo-service", () => ({ todoServices: () => services }));
vi.mock("../native-runtime/native-runtime-service", () => ({ getNativeRuntimeService: () => runtime }));

describe("scheduled execution permissions after session binding", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    runtime.messageSnapshot.mockResolvedValue({ events: [] });
    execution.target = { agentType: "codex", permissionMode: "bypassPermissions" };
  });

  it.each(["codex", "opencode", "claude-code", "zcode", "qoder", "workbuddy", "copilot"])(
    "sets full access before admitting %s and leaves admitted work alone", async agentType => {
      execution.target.agentType = agentType;
      await dispatchScheduledTodos();
      expect(runtime.setPermissionMode).toHaveBeenCalledWith("bound", "full-access");
      expect(runtime.setPermissionMode.mock.invocationCallOrder[0]).toBeLessThan(runtime.enqueueMessage.mock.invocationCallOrder[0]!);
      runtime.messageSnapshot.mockResolvedValue({ item: {}, events: [] });
      await dispatchScheduledTodos();
      expect(runtime.enqueueMessage).toHaveBeenCalledOnce();
      expect(runtime.setPermissionMode).toHaveBeenCalledOnce();
    });

  it("uses the Harness native preset and retries a failed write before dispatch", async () => {
    execution.target.agentType = "deepseek-harness";
    runtime.setNativePermissionPreset.mockRejectedValueOnce(new Error("offline"));
    await dispatchScheduledTodos();
    expect(runtime.enqueueMessage).not.toHaveBeenCalled();
    await dispatchScheduledTodos();
    expect(runtime.setNativePermissionPreset).toHaveBeenCalledTimes(2);
    expect(runtime.setNativePermissionPreset).toHaveBeenCalledWith("bound", "danger-full-access");
    expect(runtime.setPermissionMode).not.toHaveBeenCalled();
    expect(runtime.enqueueMessage).toHaveBeenCalledOnce();
  });

  it.each([["default", "request-approval"], ["acceptEdits", "auto-approval"]])("respects explicit %s", async (mode, expected) => {
    execution.target.permissionMode = mode;
    await dispatchScheduledTodos();
    expect(runtime.setPermissionMode).toHaveBeenCalledWith("bound", expected);
  });

  it.each(["grok", "agy", "customer-agent"])("keeps unsupported targets out of scheduled Todos: %s", async agentType => {
    await expect(validateExecutionTarget({ agentType, cwd: process.cwd(), permissionMode: "bypassPermissions" }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
  });
});
