import { describe, expect, it } from "vitest";
import { CaAgentService } from "./service.js";

describe("CaAgentService attachments", () => {
  it("passes staged file references into the agent loop", async () => {
    const messages: Array<{ role: string; content: string }> = [];
    const session = {
      id: "session-1", title: "Test", metadata: { cwd: "/tmp" },
      created: new Date().toISOString(), updated: new Date().toISOString(), status: "idle",
      messages, events: [],
    };
    let received: Record<string, unknown> | undefined;
    const agent = {
      async *run(_input: string, _sessionId: string, _images: string[] | undefined, options: Record<string, unknown>) {
        received = options;
        yield { type: "done", finalText: "ok" };
      },
      abort() {},
    };
    const store = {
      get: async () => session,
      list: async () => [session],
      getSummary: async () => ({ ...session, messages: undefined, events: undefined }),
      addMessage: async (_id: string, message: { role: string; content: string }) => { messages.push(message); },
      addEvent: async () => undefined,
      update: async () => session,
      create: async () => session,
      delete: async () => undefined,
      rename: async () => session,
    };
    const service = new CaAgentService(store as never, async () => ({ provider: "test", modelId: "test" }), async () => agent as never);
    const { runId } = await service.start({
      id: "session-1", input: "read it",
      attachments: [{ name: "report.csv", mimeType: "text/csv", data: "YQ==", localPath: "/tmp/report.csv" }],
    });
    for await (const _event of service.events("session-1", runId)) { /* drain */ }
    expect(received).toMatchObject({
      attachments: [{ name: "report.csv", data: "YQ==", localPath: "/tmp/report.csv" }],
    });
  });
});
