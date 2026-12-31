import { expect, it, vi } from "vitest";
import { isLoopCommand, runLoopCommand } from "./loop-command";

function setup() {
  const task = { id: "abcdef123", cron: "5m", prompt: "ping", createdAt: 0, recurring: true, enabled: true };
  const api = {
    createSession: vi.fn(), cronCreate: vi.fn().mockResolvedValue(task),
    cronList: vi.fn().mockResolvedValue([task]), cronPause: vi.fn().mockResolvedValue(task),
    cronResume: vi.fn(), cronDelete: vi.fn(), cronDeleteAll: vi.fn(),
  };
  return {
    conversationApi: api, sessionId: "existing", cronTasks: [task], composerAgentType: "codex" as const,
    workspacePath: "/repo", setCronTasks: vi.fn(), setSessionId: vi.fn(), onSessionCreated: vi.fn(),
    clearSubmittedComposer: vi.fn(), addMessage: vi.fn(),
  };
}

it("leaves ordinary input alone", async () => {
  const ctx = setup();
  expect(isLoopCommand("/loopback")).toBe(false);
  expect(await runLoopCommand("hello", ctx)).toBe(false);
  expect(ctx.clearSubmittedComposer).not.toHaveBeenCalled();
});

it("expands an abbreviated task id and refreshes the queue", async () => {
  const ctx = setup();
  expect(await runLoopCommand("/loop pause abcdef", ctx)).toBe(true);
  expect(ctx.conversationApi.cronPause).toHaveBeenCalledWith("abcdef123");
  expect(ctx.setCronTasks).toHaveBeenCalledWith(ctx.cronTasks);
});

it("creates a session for a natural-language schedule using the selected engine and directory", async () => {
  const ctx = setup();
  ctx.conversationApi.createSession.mockResolvedValue({ id: "created" });
  const message = "每隔5分钟 ping";
  expect(isLoopCommand(message)).toBe(true);
  await runLoopCommand(message, { ...ctx, sessionId: null });
  expect(ctx.conversationApi.createSession).toHaveBeenCalledWith("ping", undefined, "codex", "/repo");
  expect(ctx.conversationApi.cronCreate).toHaveBeenCalledWith("5分钟", "ping", { sessionId: "created" });
  expect(ctx.clearSubmittedComposer).toHaveBeenCalledOnce();
});
