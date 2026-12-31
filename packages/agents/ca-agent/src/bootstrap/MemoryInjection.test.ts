import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  getDatabase,
  type AgentEvent,
  type IModelProvider,
  type StreamEvent,
} from "@agent/core";
import { SQLiteMemoryStore } from "@agent/memory-providers";
import { AgentBuilder } from "./AgentBuilder.js";
import { MemorySaveTool, MemorySearchTool } from "../infrastructure/tools/builtin/context/MemoryTool.js";
import { memoryScopesForRun } from "../domain/memory/scopes.js";

type Turn = { text?: string; toolCall?: { id: string; name: string; arguments: Record<string, unknown> } };

/** Replays a fixed script of turns, then answers with plain text. */
function scriptedModel(turns: Turn[]): IModelProvider {
  let index = 0;
  return {
    providerId: "mock",
    modelId: "mock-model",
    streamChat: async function* (): AsyncIterable<StreamEvent> {
      const turn = turns[index++] ?? { text: "done" };
      if (turn.toolCall) yield { type: "tool_call", toolCall: turn.toolCall };
      else yield { type: "text_chunk", text: turn.text ?? "done" };
      yield { type: "text_done" };
    },
    countTokens: async () => 10,
    supportsModel: () => true,
  };
}

async function run(
  model: IModelProvider,
  options: {
    base: string;
    repo: string;
    sessionId: string;
    agentId: string;
    store: SQLiteMemoryStore;
    input?: string;
  },
): Promise<AgentEvent[]> {
  const scopes = memoryScopesForRun({
    projectRoot: options.repo,
    sessionId: options.sessionId,
    agentId: options.agentId,
  });
  const loop = await new AgentBuilder()
    .withWorkingDirectory(options.repo)
    .withDataDirectory(options.base)
    .withModelProvider(model)
    .withMemoryStore(options.store)
    .withMemoryScope({ scope: "session", scopeId: options.sessionId })
    .withMemoryScope({ scope: "agent", scopeId: options.agentId })
    .withTool(new MemorySearchTool(options.store, { agentId: options.agentId }))
    .withTool(new MemorySaveTool(options.store, { agentId: options.agentId }))
    .build();

  const events: AgentEvent[] = [];
  for await (const event of loop.run(options.input ?? "测试记忆", options.sessionId)) events.push(event);
  expect(scopes.length).toBeGreaterThan(0);
  return events;
}

function toolResults(events: AgentEvent[]): string[] {
  return events
    .filter((event): event is Extract<AgentEvent, { type: "tool_result" }> => event.type === "tool_result")
    .map((event) => String(event.result?.content ?? ""));
}

describe("memory across runs", () => {
  it("recalls a memory saved by an earlier session in the same project", async () => {
    const base = mkdtempSync(join(tmpdir(), "customer-agent-memory-e2e-"));
    const repo = join(base, "repo");
    const store = new SQLiteMemoryStore(base);

    try {
      const saved = await run(
        scriptedModel([{
          toolCall: {
            id: "call-save",
            name: "memory_save",
            arguments: {
              name: "build-command",
              description: "构建命令",
              type: "project",
              content: "本项目使用 bun run build 构建。",
            },
          },
        }]),
        { base, repo, sessionId: "session-a", agentId: "agent-1", store },
      );
      expect(toolResults(saved).join("\n")).toContain("Saved memory");

      // A different session, same project: the memory must be reachable.
      const recalled = await run(
        scriptedModel([{
          toolCall: { id: "call-search", name: "memory_search", arguments: { query: "构建" } },
        }]),
        { base, repo, sessionId: "session-b", agentId: "agent-1", store },
      );
      expect(toolResults(recalled).join("\n")).toContain("bun run build");
    } finally {
      getDatabase(base).close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("does not leak a project memory into a different project", async () => {
    const base = mkdtempSync(join(tmpdir(), "customer-agent-memory-e2e-"));
    const repoA = join(base, "repo-a");
    const repoB = join(base, "repo-b");
    const store = new SQLiteMemoryStore(base);

    try {
      await run(
        scriptedModel([{
          toolCall: {
            id: "call-save",
            name: "memory_save",
            arguments: { name: "only-a", description: "A 项目", type: "project", content: "A 项目专用约定" },
          },
        }]),
        { base, repo: repoA, sessionId: "session-a", agentId: "agent-1", store },
      );

      const other = await run(
        scriptedModel([{
          toolCall: { id: "call-search", name: "memory_search", arguments: { query: "专用约定" } },
        }]),
        { base, repo: repoB, sessionId: "session-c", agentId: "agent-1", store },
      );
      expect(toolResults(other).join("\n")).toContain("No matching memories");
    } finally {
      getDatabase(base).close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("injects recalled memory into the system prompt of a later run", async () => {
    const base = mkdtempSync(join(tmpdir(), "customer-agent-memory-e2e-"));
    const repo = join(base, "repo");
    const store = new SQLiteMemoryStore(base);

    try {
      await store.set({
        name: "reply-language",
        description: "回复语言",
        type: "user",
        content: "始终使用中文回复。",
        scope: "global",
      });

      let systemPrompt = "";
      const model: IModelProvider = {
        providerId: "mock",
        modelId: "mock-model",
        streamChat: async function* (messages): AsyncIterable<StreamEvent> {
          systemPrompt = messages.find((message) => message.role === "system")?.content ?? "";
          yield { type: "text_chunk", text: "好的" };
          yield { type: "text_done" };
        },
        countTokens: async () => 10,
        supportsModel: () => true,
      };

      await run(model, {
        base, repo, sessionId: "session-d", agentId: "agent-1", store,
        input: "回复语言偏好是什么",
      });

      expect(systemPrompt).toContain("始终使用中文回复");
      expect(systemPrompt).toContain("## Memory Rules");
    } finally {
      getDatabase(base).close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
