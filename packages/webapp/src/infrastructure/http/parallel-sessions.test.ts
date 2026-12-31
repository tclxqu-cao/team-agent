import { describe, expect, it, vi } from "vitest";
import { AgentHttpGateway } from "@agent/shared/http/agent-gateway";

describe("parallel session HTTP gateway", () => {
  it("creates and reopens associations through the shared authenticated transport", async () => {
    const members = ["codex", "zcode"].map(agentType => ({
      id: `runtime:${agentType}:1`, agentType, title: "question", cwd: "/repo", status: "idle",
    }));
    const group = { id: "group", title: "question", cwd: "/repo", members };
    const http = { post: vi.fn().mockResolvedValue(group), get: vi.fn().mockResolvedValue(group) };
    const gateway = new AgentHttpGateway(http as never, {} as never);
    const notify = vi.fn();
    const unsubscribe = gateway.onEvent(notify);
    const input = { title: "question", cwd: "/repo", agentTypes: ["codex", "zcode"] as Array<"codex" | "zcode"> };
    await expect(gateway.createParallelSessions(input)).resolves.toEqual(group);
    await expect(gateway.getParallelSessionGroup("runtime:codex:1")).resolves.toEqual(group);
    unsubscribe();
    expect(notify.mock.calls.map(([event]) => event)).toEqual(members.map(member => ({
      type: "session_summary", _sid: member.id, session: expect.objectContaining(member),
    })));
    expect(http.post).toHaveBeenCalledWith("/api/sessions/parallel", input);
    expect(http.get).toHaveBeenCalledWith("/api/sessions/parallel?sessionId=runtime%3Acodex%3A1");
  });
});
