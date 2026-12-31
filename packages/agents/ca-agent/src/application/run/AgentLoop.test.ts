import { describe, it, expect, vi } from "vitest";
import { getEventListeners } from "node:events";
import { AgentLoop } from './AgentLoop.js';
import type { AgentConfig, AgentEvent, AgentTurnContext } from '@agent/core';
import type { IModelProvider, StreamEvent, Message, StreamOptions } from '@agent/core';
import { estimateRequestTokens } from '@agent/core';
import type { IToolRegistry, IToolExecutor, ToolContext, ToolResult } from '@agent/core';
import type { IContextAssembler, AssembledContext } from '@agent/core';
import type { MemoryAccess } from '@agent/core';

function createMockModel(): IModelProvider {
  return {
    providerId: "mock",
    modelId: "mock-model",
    streamChat: async function* (): AsyncIterable<StreamEvent> {
      yield { type: "text_chunk", text: "Hello" };
      yield { type: "text_done" };
    },
    countTokens: async () => 10,
    supportsModel: () => true,
  };
}

function createMockToolRegistry(): IToolRegistry & IToolExecutor {
  const tools = new Map();
  tools.set("echo", {
    name: "echo",
    description: "Echo tool",
    parameters: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
    schema: { safeParse: (v: unknown) => ({ success: true as const, data: v }) },
    execute: async (p: Record<string, unknown>): Promise<ToolResult> => ({
      toolCallId: "", content: `echo: ${p.message}`,
    }),
  });

  return {
    register: vi.fn(),
    unregister: vi.fn(),
    get: (name: string) => tools.get(name),
    getAll: () => Array.from(tools.values()),
    getDefinitions: () => [{ name: "echo", description: "Echo tool", parameters: { type: "object", properties: { message: { type: "string" } } } }],
    execute: async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
      const tool = tools.get(name);
      if (!tool) return { toolCallId: "", content: `Unknown tool: ${name}`, isError: true };
      return tool.execute(args, {} as ToolContext);
    },
    validate: () => true,
  };
}

function createMockContextAssembler(): IContextAssembler {
  return {
    assemble: async (): Promise<AssembledContext> => ({
      systemPrompt: "You are a helpful assistant.",
      systemSections: {
        systemBase: "You are a helpful assistant.",
        environment: "",
        projectContext: "",
        skills: "",
        embeddedTools: "",
        memory: "",
      },
      messages: [],
      tokenBudget: 100_000,
      tokenUsed: 50,
    }),
  };
}

function createMockMemoryStore(): MemoryAccess {
  return {
    get: async () => null,
    set: async () => {},
    delete: async () => {},
    list: async () => [],
    search: async () => [],
    generateContext: async () => "",
    getIndex: async () => "",
  };
}

function createConfig(overrides?: Partial<AgentConfig>): AgentConfig {
  return {
    modelProvider: createMockModel(),
    toolRegistry: createMockToolRegistry(),
    toolExecutor: createMockToolRegistry(),
    contextAssembler: createMockContextAssembler(),
    skillRegistry: { register: async () => {}, unregister: () => {}, get: () => undefined, getAll: () => [], findMatching: () => [], getSkillPrompts: async () => "", setModelProvider: () => {} },
    memoryStore: createMockMemoryStore(),
    workingDirectory: "/tmp",
    maxTokens: 100_000,
    ...overrides,
  };
}

describe("AgentLoop memory injection", () => {
  it("asks the memory store for context inside the configured scopes", async () => {
    const calls: Array<{ query: string; options?: { scopes?: readonly { scope: string; scopeId: string }[] } }> = [];
    const store = createMockMemoryStore();
    store.generateContext = async (query, _maxTokens, options) => {
      calls.push({ query, options });
      return "- [project] build: 运行 bun run build";
    };
    const scopes = [
      { scope: "session" as const, scopeId: "s-1" },
      { scope: "project" as const, scopeId: "/repo" },
    ];

    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({ memoryStore: store, memoryScopes: scopes })).run("How do I build?", "scoped-memory")) {
      events.push(event);
    }

    expect(calls).toHaveLength(1);
    expect(calls[0].query).toBe("How do I build?");
    expect(calls[0].options?.scopes).toEqual(scopes);
    expect(events.some((event) => event.type === "done")).toBe(true);
  });

  it("omits scope options when the run declares none", async () => {
    const calls: unknown[] = [];
    const store = createMockMemoryStore();
    store.generateContext = async (query, _maxTokens, options) => {
      calls.push(options);
      return "";
    };

    for await (const _event of new AgentLoop(createConfig({ memoryStore: store })).run("Hi", "unscoped-memory")) {
      // drain
    }

    expect(calls).toEqual([undefined]);
  });
});

describe("AgentLoop", () => {
  it("aggregates reported request snapshots without substituting context estimates", async () => {
    const model = createMockModel();
    let request = 0;
    model.streamChat = async function* () {
      request++;
      if (request === 1) {
        yield { type: "usage", usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } };
        yield { type: "usage", usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 } };
        yield { type: "tool_call", toolCall: { id: "echo-1", name: "echo", arguments: { message: "hi" } } };
      } else {
        yield { type: "text_chunk", text: "OK" };
        yield { type: "usage", usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24 } };
      }
      yield { type: "text_done" };
    };
    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({ modelProvider: model })).run("Hi", "reported")) events.push(event);
    expect(events.find((event) => event.type === "done")).toMatchObject({
      usage: { inputTokens: 30, outputTokens: 7, totalTokens: 37, source: "provider", coverage: "complete" },
    });
    expect(events.some((event) => (event as { type: string }).type === "usage")).toBe(false);
  });

  it("keeps missing usage unknown and marks partially metered requests", async () => {
    const unknown: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig()).run("Hi", "unknown")) unknown.push(event);
    expect(unknown.find((event) => event.type === "done")).not.toHaveProperty("usage");
    const model = createMockModel();
    let request = 0;
    model.streamChat = async function* () {
      if (++request === 1) {
        yield { type: "tool_call", toolCall: { id: "echo-1", name: "echo", arguments: { message: "hi" } } };
      } else {
        yield { type: "text_chunk", text: "OK" };
        yield { type: "usage", usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24 } };
      }
    };
    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({ modelProvider: model })).run("Hi", "partial")) events.push(event);
    expect(events.find((event) => event.type === "done")).toMatchObject({ usage: { inputTokens: 20, outputTokens: 4, coverage: "partial" } });
  });

  it("attaches late reported usage to the first terminal error", async () => {
    const model = createMockModel();
    model.streamChat = async function* () {
      yield { type: "text_chunk", text: "Partial" };
      yield { type: "error", message: "output max_tokens reached" };
      yield { type: "usage", usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24 } };
      yield { type: "error", message: "later error must not replace the first" };
    };
    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({ modelProvider: model })).run("Hi", "late-usage")) events.push(event);
    expect(events.filter((event) => event.type === "error")).toEqual([{
      type: "error", message: "output max_tokens reached", step: 1, turnId: events[0]?.turnId,
      usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24, source: "provider", coverage: "complete" },
    }]);
  });

  it("does not reuse usage from a completed request after a cancelled follow-up", async () => {
    const model = createMockModel();
    let request = 0;
    let loop: AgentLoop;
    model.streamChat = async function* () {
      if (++request === 1) {
        yield { type: "usage", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } };
        yield { type: "tool_call", toolCall: { id: "echo-1", name: "echo", arguments: { message: "hi" } } };
      } else {
        loop.abort();
        throw new Error("request aborted");
      }
    };
    loop = new AgentLoop(createConfig({ modelProvider: model }));
    const events: AgentEvent[] = [];
    for await (const event of loop.run("Hi", "cancel-follow-up")) events.push(event);
    expect(events.find((event) => event.type === "turn_aborted")).toMatchObject({ usage: {
      inputTokens: 10, outputTokens: 2, totalTokens: 12, coverage: "partial",
    } });
  });

  it("emits cancellation rather than success when abort closes a model stream normally", async () => {
    const model = createMockModel();
    let loop: AgentLoop;
    model.streamChat = async function* () {
      yield { type: "text_chunk", text: "Partial" };
      loop.abort();
      yield { type: "text_done" };
    };
    loop = new AgentLoop(createConfig({ modelProvider: model }));
    const events: AgentEvent[] = [];
    for await (const event of loop.run("Hi", "cancel-normal-close")) events.push(event);
    expect(events.at(-1)?.type).toBe("turn_aborted");
    expect(events.some((event) => event.type === "done")).toBe(false);
  });

  it("caps an oversized setting to the runtime 8192 window and reserves output and native tools", async () => {
    const model = createMockModel();
    model.getContextWindow = async () => 8192;
    model.countRequestTokens = async (messages, tools) => estimateRequestTokens(messages, tools);
    let options: StreamOptions | undefined;
    model.streamChat = async function* (messages, opts) {
      options = opts;
      expect(estimateRequestTokens(messages, opts?.tools) + opts!.maxTokens!).toBeLessThan(8192);
      yield { type: "text_chunk", text: "OK" };
    };
    const assembler = createMockContextAssembler();
    const assemble = vi.spyOn(assembler, "assemble");
    const events = [];
    for await (const event of new AgentLoop(createConfig({ modelProvider: model, contextAssembler: assembler, maxTokens: 8192000 })).run("你好", "8k")) events.push(event);
    expect(options?.maxTokens).toBe(1024);
    expect(assemble.mock.calls[0][0].tools).toBe("");
    expect(assemble.mock.calls[0][0].maxTokens).toBeLessThan(8192 - 1024);
    expect(events.find((e) => e.type === "context_usage")).toMatchObject({ usage: { maxTokens: 8192 } });
  });

  it("keeps the legacy 1/8 output heuristic when no profile ceiling is configured", async () => {
    const model = createMockModel();
    let maxTokens = 0;
    model.countRequestTokens = async () => 10;
    model.streamChat = async function* (_messages, options) {
      maxTokens = options!.maxTokens!;
      yield { type: "text_chunk", text: "OK" };
    };

    for await (const _ of new AgentLoop(createConfig({ modelProvider: model, maxTokens: 100_000 })).run("Hi", "legacy")) { /* consume */ }

    expect(maxTokens).toBe(12_500);
  });

  it("uses an explicit 32K profile output ceiling when context is available", async () => {
    const model = createMockModel();
    let maxTokens = 0;
    model.countRequestTokens = async () => 10;
    model.streamChat = async function* (_messages, options) {
      maxTokens = options!.maxTokens!;
      yield { type: "text_chunk", text: "OK" };
    };

    for await (const _ of new AgentLoop(createConfig({
      modelProvider: model,
      maxTokens: 100_000,
      maxOutputTokens: 32_768,
    })).run("Hi", "step")) { /* consume */ }

    expect(maxTokens).toBe(32_768);
  });

  it("does not auto-compact when only display reasoning exceeds the 60% threshold", async () => {
    const model = createMockModel();
    const assembler = createMockContextAssembler();
    assembler.assemble = async () => ({
      systemPrompt: "You are a helpful assistant.",
      systemSections: {
        systemBase: "You are a helpful assistant.",
        environment: "",
        projectContext: "",
        skills: "",
        embeddedTools: "",
        memory: "",
      },
      messages: [
        {
          role: "assistant",
          content: "prior answer",
          presentation: {
            reasoning: [{ itemId: "reasoning-1", sectionIndex: 0, text: "x".repeat(200_000) }],
          },
        },
        { role: "user", content: "continue" },
      ],
      tokenBudget: 100_000,
      tokenUsed: 50,
    });
    const events: AgentEvent[] = [];

    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
      contextAssembler: assembler,
      maxTokens: 100_000,
      maxOutputTokens: 32_768,
    })).run("continue", "display-reasoning")) events.push(event);

    expect(events.some((event) => (
      event.type === "runtime_progress" && event.progressId === "context-compaction"
    ))).toBe(false);
    expect(events.some((event) => event.type === "compacted")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "Hello" });
  });

  it("prunes an oversized recent tool result before compacting conversation history", async () => {
    const model = createMockModel();
    model.countRequestTokens = async (messages, tools) => estimateRequestTokens(messages, tools);
    let sent: Message[] = [];
    let calls = 0;
    model.streamChat = async function* (messages) {
      if (calls++ === 0) yield { type: "tool_call", toolCall: { id: "call1", name: "echo", arguments: {} } };
      else { sent = messages; yield { type: "text_chunk", text: "OK" }; }
    };
    const executor = createMockToolRegistry();
    executor.execute = async () => ({ toolCallId: "call1", content: "中文".repeat(10000) });
    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({ modelProvider: model, toolExecutor: executor, maxTokens: 8192 })).run("检查文件", "8k")) {
      events.push(event);
    }
    expect(calls).toBe(2);
    expect(events.some(event => event.type === "compacted")).toBe(false);
    expect(sent).toContainEqual(expect.objectContaining({ role: "user", content: "检查文件" }));
    expect(sent.find((m) => m.toolCallId === "call1")?.content.length).toBeLessThan(600);
    expect(sent.find((m) => m.toolCalls)?.toolCalls?.[0].id).toBe("call1");
  });

  it("counts an unchanged model request once", async () => {
    const model = createMockModel();
    const count = vi.fn(async (messages: Message[]) => estimateRequestTokens(messages));
    model.countRequestTokens = count;
    const agent = new AgentLoop(createConfig({ modelProvider: model }));
    for await (const _ of agent.run("one request", "count-once")) { /* consume */ }
    expect(count.mock.calls.filter(([messages]) => messages.some(message => message.content === "one request")))
      .toHaveLength(1);
  });

  it("omits tool definitions explicitly excluded by the execution policy", async () => {
    const model = createMockModel();
    const stream = vi.spyOn(model, "streamChat");
    const agent = new AgentLoop(createConfig({ modelProvider: model }), undefined, []);
    for await (const _ of agent.run("no tools permitted", "restricted")) { /* consume */ }
    expect(stream.mock.calls[0]?.[1]?.tools).toBeUndefined();
  });

  it("recovers a provider context error once, preserving the current input", async () => {
    const model = createMockModel();
    const requests: Message[][] = [];
    let summaries = 0;
    model.countRequestTokens = async () => 1_500;
    model.streamChat = async function* (messages) {
      if (messages[0]?.content.includes("summarizing a conversation")) {
        summaries++;
        yield { type: "text_chunk", text: "condensed past" };
        yield { type: "text_done" };
        return;
      }
      requests.push(messages);
      if (requests.length === 1) yield { type: "error", code: "context_length_exceeded", message: "Input too long" };
      else yield { type: "text_chunk", text: "recovered" };
    };
    const assembler = createMockContextAssembler();
    const assemble = assembler.assemble.bind(assembler);
    assembler.assemble = async params => ({ ...await assemble(params), messages: [
      { role: "user", content: "old question" },
      { role: "assistant", content: "Old context. ".repeat(5_000) },
    ] });
    const agent = new AgentLoop(createConfig({ modelProvider: model, contextAssembler: assembler }));
    const events: AgentEvent[] = [];
    for await (const event of agent.run("current question", "overflow-recovery")) events.push(event);
    expect(summaries).toBe(1);
    expect(requests).toHaveLength(2);
    expect(requests[1].at(-1)).toMatchObject({ role: "user", content: "current question" });
    expect(events.filter(event => event.type === "context_usage").map(event => event.step)).toEqual([1, 1]);
    expect(events.some(event => event.type === "error")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "recovered" });
  });

  it("does not retry a context error after publishing output", async () => {
    const model = createMockModel();
    let requests = 0;
    model.streamChat = async function* () {
      requests++;
      yield { type: "text_chunk", text: "visible" };
      yield { type: "error", code: "context_length_exceeded", message: "Input too long" };
    };
    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({ modelProvider: model })).run("current", "partial-overflow")) events.push(event);
    expect(requests).toBe(1);
    expect(events.find(event => event.type === "error")).toMatchObject({ code: "context_limit" });
  });

  it("reports fixed overhead exceeding the budget without issuing an invalid chat request", async () => {
    const model = createMockModel();
    model.countRequestTokens = async () => 9000;
    const stream = vi.spyOn(model, "streamChat");
    const events = [];
    for await (const e of new AgentLoop(createConfig({ modelProvider: model, maxTokens: 8192 })).run("Hi", "8k")) events.push(e);
    expect(stream).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ type: "error", code: "context_limit" });
  });

  it("fits a 7248 token desktop prompt into 8192 by sizing the output to the remaining space", async () => {
    const model = createMockModel();
    model.countRequestTokens = async () => 7248;
    let maxTokens = 0;
    model.streamChat = async function* (_messages, options) {
      maxTokens = options!.maxTokens!;
      yield { type: "text_chunk", text: "OK" };
    };
    for await (const _ of new AgentLoop(createConfig({ modelProvider: model, maxTokens: 8192 })).run("Hi", "8k")) { /* consume */ }
    expect(maxTokens).toBe(688);
  });

  it("should complete a simple run without tools", async () => {
    const loop = new AgentLoop(createConfig());
    const events: AgentEvent[] = [];

    for await (const event of loop.run("Hi", "test-session")) {
      events.push(event);
    }

    const textChunks = events.filter((e) => e.type === "text_chunk");
    expect(textChunks.length).toBeGreaterThan(0);
    expect(textChunks[0].text).toBe("Hello");

    const doneEvent = events[events.length - 1];
    expect(doneEvent.type).toBe("done");
  });

  it("does not preload skills or run hidden semantic matching", async () => {
    const assembler = createMockContextAssembler();
    const assemble = vi.spyOn(assembler, "assemble");
    const getSkillPrompts = vi.fn(async () => "must not be injected");
    const skillRegistry = {
      register: () => {}, unregister: () => {}, get: () => undefined, getAll: () => [],
      findMatching: () => [], getSkillPrompts, setModelProvider: () => {},
    };

    for await (const _ of new AgentLoop(createConfig({ contextAssembler: assembler, skillRegistry })).run("1M context", "s1")) { /* consume */ }

    expect(getSkillPrompts).not.toHaveBeenCalled();
    expect(assemble.mock.calls[0][0].skillPrompts).toBe("");
  });

  it("loads an explicitly activated allowed skill without changing the user message", async () => {
    const assembler = createMockContextAssembler();
    const assemble = vi.spyOn(assembler, "assemble");
    const load = vi.fn(async (name: string, enabled: string[] | null | undefined) =>
      name === "portfolio-works" && enabled?.includes(name)
        ? { name, description: "Works", triggers: [], filePath: "", source: "custom" as const, prompt: "Return the works artifact." }
        : null);
    const skillRegistry = {
      register: () => {}, unregister: () => {}, get: () => undefined, getAll: () => [],
      findMatching: () => [], getSkillPrompts: async () => "", load, setModelProvider: () => {},
    };

    for await (const _ of new AgentLoop(createConfig({
      contextAssembler: assembler,
      skillRegistry,
      enabledSkills: ["portfolio-works"],
      activatedSkills: ["portfolio-works"],
    })).run("原始消息", "s1")) { /* consume */ }

    expect(load).toHaveBeenCalledWith("portfolio-works", ["portfolio-works"]);
    expect(assemble.mock.calls[0][0]).toMatchObject({
      userMessage: "原始消息",
      skillPrompts: "## Skill: portfolio-works\nReturn the works artifact.",
    });
  });

  it("loads an exact leading slash Skill without changing the user message", async () => {
    const assembler = createMockContextAssembler();
    const assemble = vi.spyOn(assembler, "assemble");
    const load = vi.fn(async (name: string) => name === "computer-use"
      ? { name, description: "Computer", triggers: [], filePath: "", source: "custom" as const, prompt: "Use computer." }
      : null);
    const skillRegistry = {
      register: () => {}, unregister: () => {}, get: () => undefined, getAll: () => [],
      findMatching: () => [], getSkillPrompts: async () => "", load, setModelProvider: () => {},
    };
    const input = "/computer-use 打开系统设置";

    for await (const _ of new AgentLoop(createConfig({ contextAssembler: assembler, skillRegistry })).run(input, "slash-skill")) { /* consume */ }

    expect(load).toHaveBeenCalledWith("computer-use", undefined);
    expect(assemble.mock.calls[0][0]).toMatchObject({
      userMessage: input,
      skillPrompts: "## Skill: computer-use\nUse computer.",
    });
  });

  it("does not preload a Skill for natural language or an unknown slash command", async () => {
    const assembler = createMockContextAssembler();
    const assemble = vi.spyOn(assembler, "assemble");
    const load = vi.fn(async () => null);
    const skillRegistry = {
      register: () => {}, unregister: () => {}, get: () => undefined, getAll: () => [],
      findMatching: () => [], getSkillPrompts: async () => "", load, setModelProvider: () => {},
    };

    for await (const _ of new AgentLoop(createConfig({ contextAssembler: assembler, skillRegistry })).run("帮我操作电脑", "plain-skill")) { /* consume */ }
    for await (const _ of new AgentLoop(createConfig({ contextAssembler: assembler, skillRegistry })).run("/missing do it", "missing-skill")) { /* consume */ }

    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith("missing", undefined);
    expect(assemble.mock.calls.map(([request]) => request.skillPrompts)).toEqual(["", ""]);
  });

  it("does not inject a slash Skill excluded by enabledSkills", async () => {
    const assembler = createMockContextAssembler();
    const assemble = vi.spyOn(assembler, "assemble");
    const load = vi.fn(async (_name: string, enabled: string[] | null | undefined) =>
      enabled?.includes("computer-use")
        ? { name: "computer-use", description: "Computer", triggers: [], filePath: "", source: "custom" as const, prompt: "Use computer." }
        : null);
    const skillRegistry = {
      register: () => {}, unregister: () => {}, get: () => undefined, getAll: () => [],
      findMatching: () => [], getSkillPrompts: async () => "", load, setModelProvider: () => {},
    };

    for await (const _ of new AgentLoop(createConfig({
      contextAssembler: assembler,
      skillRegistry,
      enabledSkills: ["another-skill"],
    })).run("/computer-use click", "blocked-slash-skill")) { /* consume */ }

    expect(load).toHaveBeenCalledWith("computer-use", ["another-skill"]);
    expect(assemble.mock.calls[0][0].skillPrompts).toBe("");
  });

  it("injects a Skill only once when trusted activation matches the slash command", async () => {
    const assembler = createMockContextAssembler();
    const assemble = vi.spyOn(assembler, "assemble");
    const load = vi.fn(async (name: string) => ({
      name,
      description: "Computer",
      triggers: [],
      filePath: "",
      source: "custom" as const,
      prompt: "Use computer.",
    }));
    const skillRegistry = {
      register: () => {}, unregister: () => {}, get: () => undefined, getAll: () => [],
      findMatching: () => [], getSkillPrompts: async () => "", load, setModelProvider: () => {},
    };

    for await (const _ of new AgentLoop(createConfig({
      contextAssembler: assembler,
      skillRegistry,
      activatedSkills: ["computer-use"],
    })).run("/computer-use click", "dedupe-slash-skill")) { /* consume */ }

    expect(load).toHaveBeenCalledTimes(1);
    expect(assemble.mock.calls[0][0].skillPrompts).toBe("## Skill: computer-use\nUse computer.");
  });

  it("does not expose Skill tools when the exact Skill allowlist is empty", async () => {
    const model = createMockModel();
    let toolNames: string[] = [];
    model.streamChat = async function* (_messages, options) {
      toolNames = (options?.tools ?? []).map((tool) => tool.name);
      yield { type: "text_chunk", text: "OK" };
    };
    const registry = createMockToolRegistry();
    registry.getDefinitions = () => [
      { name: "echo", description: "Echo", parameters: { type: "object" } },
      { name: "skill_discover", description: "Discover", parameters: { type: "object" } },
      { name: "skill_load", description: "Load", parameters: { type: "object" } },
    ];

    for await (const _ of new AgentLoop(createConfig({
      modelProvider: model,
      toolRegistry: registry,
      toolExecutor: registry,
      enabledTools: ["echo"],
      enabledSkills: [],
      allowUnlistedDynamicTools: false,
    })).run("hello", "no-skills")) { /* consume */ }

    expect(toolNames).toEqual(["echo"]);
  });

  it("emits complete context usage before model output", async () => {
    const loop = new AgentLoop(createConfig());
    const events: AgentEvent[] = [];

    for await (const event of loop.run("Hi", "test-session", ["data:image/png;base64,abc"])) {
      events.push(event);
    }

    const usageIndex = events.findIndex((event) => event.type === "context_usage");
    const textIndex = events.findIndex((event) => event.type === "text_chunk");
    expect(usageIndex).toBeGreaterThanOrEqual(0);
    expect(usageIndex).toBeLessThan(textIndex);
    const usageEvent = events[usageIndex];
    expect(usageEvent.type).toBe("context_usage");
    if (usageEvent.type === "context_usage") {
      expect(usageEvent.usage.providerId).toBe("mock");
      expect(usageEvent.usage.modelId).toBe("mock-model");
      expect(usageEvent.usage.segments.find((s) => s.category === "images")?.tokens).toBe(1000);
      expect(usageEvent.usage.segments.find((s) => s.category === "nativeToolDefinitions")?.tokens).toBeGreaterThan(0);
    }
  });

  it("should handle tool calls from model", async () => {
    let callCount = 0;
    const modelWithTool = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        callCount++;
        if (callCount === 1) {
          // First call: use a tool
          yield {
            type: "tool_call",
            toolCall: { id: "tc1", name: "echo", arguments: { message: "test" } },
          };
          yield { type: "text_done" };
        } else {
          // Subsequent calls: text response, no tools
          yield { type: "text_chunk", text: "Done with echo" };
          yield { type: "text_done" };
        }
      },
    };

    const loop = new AgentLoop(createConfig({ modelProvider: modelWithTool }));
    const events: AgentEvent[] = [];

    for await (const event of loop.run("Use echo", "test-session")) {
      events.push(event);
    }

    const toolCallEvents = events.filter((e) => e.type === "tool_call");
    expect(toolCallEvents.length).toBe(1);

    const toolResultEvents = events.filter((e) => e.type === "tool_result");
    expect(toolResultEvents.length).toBe(1);
    expect((toolResultEvents[0] as unknown as { result: ToolResult }).result.content).toBe("echo: test");

    const usageEvents = events.filter((e) => e.type === "context_usage");
    expect(usageEvents).toHaveLength(2);
    const secondUsage = usageEvents[1];
    expect(secondUsage.type).toBe("context_usage");
    if (secondUsage.type === "context_usage") {
      expect(secondUsage.usage.requestIndex).toBe(2);
      expect(secondUsage.usage.segments.find((s) => s.category === "toolCalls")?.tokens).toBeGreaterThan(0);
      expect(secondUsage.usage.segments.find((s) => s.category === "toolResults")?.tokens).toBeGreaterThan(0);
    }
  });

  it("delivers model-only tool data once without exposing it to events, diagnostics, or checkpoints", async () => {
    let request = 0;
    let secondRequest: Message[] = [];
    const model = {
      ...createMockModel(),
      streamChat: async function* (messages: Message[]): AsyncIterable<StreamEvent> {
        if (request++ === 0) {
          yield { type: "tool_call", toolCall: { id: "visual-1", name: "echo", arguments: {} } };
          yield { type: "tool_call", toolCall: { id: "visual-2", name: "echo", arguments: {} } };
          return;
        }
        secondRequest = messages;
        yield { type: "text_chunk", text: "seen" };
      },
    };
    const executor = createMockToolRegistry();
    executor.execute = async () => ({
      toolCallId: "",
      content: "observed",
      modelContent: "AX_SECRET_TREE",
      modelAttachments: [{
        type: "image",
        mimeType: "image/jpeg",
        dataUrl: "data:image/jpeg;base64,secret",
        width: 2,
        height: 1,
      }],
    });
    let savedCheckpoint = "";
    const diagnostics: unknown[] = [];
    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
      toolExecutor: executor,
      diagnosticObserver: (_sessionId, observation) => diagnostics.push(observation),
      runCheckpointStore: {
        load: async () => null,
        save: async (checkpoint) => { savedCheckpoint = JSON.stringify(checkpoint); },
        clear: async () => {},
      },
    })).run("look", "visual-session")) events.push(event);

    const assistantIndex = secondRequest.findIndex((message) => message.toolCalls?.length === 2);
    const toolIndices = secondRequest
      .map((message, index) => message.role === "tool" ? index : -1)
      .filter((index) => index >= 0);
    const observationIndex = secondRequest.findIndex((message) => message.name === "__tool_observation__");
    expect(assistantIndex).toBeGreaterThanOrEqual(0);
    expect(toolIndices).toHaveLength(2);
    expect(observationIndex).toBeGreaterThan(Math.max(...toolIndices));
    expect(secondRequest[observationIndex].content).toContain("AX_SECRET_TREE");
    expect(secondRequest[observationIndex].images).toEqual([
      "data:image/jpeg;base64,secret",
      "data:image/jpeg;base64,secret",
    ]);
    const publicEvents = JSON.stringify(events);
    expect(publicEvents).not.toContain("AX_SECRET_TREE");
    expect(publicEvents).not.toContain("base64,secret");
    expect(publicEvents).toContain('"mimeType":"image/jpeg"');
    expect(JSON.stringify(diagnostics)).not.toContain("AX_SECRET_TREE");
    expect(savedCheckpoint).not.toContain("base64,secret");
    expect(savedCheckpoint).not.toContain("AX_SECRET_TREE");
    expect(savedCheckpoint).not.toContain("__tool_observation__");
  });

  it("keeps model-only tool text out of automatic compaction summaries", async () => {
    const mainRequests: Message[][] = [];
    const summarizerRequests: Message[][] = [];
    let mainRequest = 0;
    const model: IModelProvider = {
      ...createMockModel(),
      countRequestTokens: async (messages) =>
        JSON.stringify(messages).includes("AX_SECRET_TREE") ? 70_000 : 100,
      streamChat: async function* (messages: Message[]): AsyncIterable<StreamEvent> {
        if (messages[0]?.content.includes("summarizing a conversation")) {
          summarizerRequests.push(messages);
          yield { type: "text_chunk", text: "safe compacted history" };
          yield { type: "text_done" };
          return;
        }
        mainRequests.push(messages);
        if (mainRequest++ === 0) {
          yield { type: "tool_call", toolCall: { id: "private-1", name: "echo", arguments: {} } };
          yield { type: "text_done" };
          return;
        }
        yield { type: "text_chunk", text: "done" };
        yield { type: "text_done" };
      },
    };
    const assembler = createMockContextAssembler();
    assembler.assemble = async () => ({
      systemPrompt: "You are a helpful assistant.",
      systemSections: {
        systemBase: "You are a helpful assistant.",
        environment: "",
        projectContext: "",
        skills: "",
        embeddedTools: "",
        memory: "",
      },
      messages: [
        ...Array.from({ length: 6 }, (_, index): Message[] => [
          { role: "user", content: `old question ${index}` },
          { role: "assistant", content: `old answer ${index} ` + "old detail ".repeat(3_000) },
        ]).flat(),
        { role: "user", content: "inspect" },
      ],
      tokenBudget: 100_000,
      tokenUsed: 50,
    });
    const executor = createMockToolRegistry();
    executor.execute = async () => ({
      toolCallId: "",
      content: "private observation available",
      modelContent: "AX_SECRET_TREE",
    });

    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
      contextAssembler: assembler,
      toolExecutor: executor,
    })).run("inspect", "compaction-private")) events.push(event);

    expect(summarizerRequests).toHaveLength(1);
    expect(JSON.stringify(summarizerRequests)).not.toContain("AX_SECRET_TREE");
    expect(JSON.stringify(events)).not.toContain("AX_SECRET_TREE");
    expect(JSON.stringify(mainRequests[1])).toContain("AX_SECRET_TREE");
    const progressIndex = events.findIndex((event) => (
      event.type === "runtime_progress" && event.progressId === "context-compaction"
    ));
    const compactedIndex = events.findIndex((event) => event.type === "compacted");
    const nextUsageIndex = events.findIndex((event, index) => (
      index > progressIndex && event.type === "context_usage"
    ));
    expect(progressIndex).toBeGreaterThanOrEqual(0);
    expect(events[progressIndex]).toMatchObject({
      type: "runtime_progress",
      phase: "status",
      label: "正在压缩上下文",
    });
    expect(compactedIndex).toBeGreaterThan(progressIndex);
    expect(nextUsageIndex).toBeGreaterThan(compactedIndex);
  });

  it("keeps twelve sequential tool rounds intact and exposes failures to the next model request", async () => {
    let request = 0;
    const seenMessages: Message[][] = [];
    const model = {
      ...createMockModel(),
      streamChat: async function* (messages: Message[]): AsyncIterable<StreamEvent> {
        seenMessages.push(messages.map((message) => ({ ...message })));
        if (request < 12) {
          request += 1;
          yield { type: "tool_call", toolCall: { id: `round-${request}`, name: "echo", arguments: { message: `step-${request}` } } };
          yield { type: "text_done" };
          return;
        }
        yield { type: "text_chunk", text: "completed-12-rounds" };
        yield { type: "text_done" };
      },
    };
    let execution = 0;
    const executor = createMockToolRegistry();
    executor.execute = async (_name, args) => {
      execution += 1;
      return execution === 1
        ? { toolCallId: "", content: "first attempt failed", isError: true }
        : { toolCallId: "", content: `ok:${String(args.message)}` };
    };
    const events: AgentEvent[] = [];

    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
      toolExecutor: executor,
    })).run("run twelve steps", "twelve-rounds")) events.push(event);

    expect(events.filter((event) => event.type === "tool_call")).toHaveLength(12);
    expect(events.filter((event) => event.type === "tool_result")).toHaveLength(12);
    expect(seenMessages[1].find((message) => message.toolCallId === "round-1")).toMatchObject({
      role: "tool",
      content: "first attempt failed",
      isError: true,
    });
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "completed-12-rounds" });
  });

  it("emits one context snapshot when a request is retried", async () => {
    let calls = 0;
    const retryModel = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        calls++;
        if (calls === 1) throw new Error("network temporary");
        yield { type: "text_chunk", text: "Recovered" };
        yield { type: "text_done" };
      },
    };

    const loop = new AgentLoop(createConfig({ modelProvider: retryModel, streamMaxRetries: 1 }));
    const events: AgentEvent[] = [];
    for await (const event of loop.run("Retry", "test-session")) events.push(event);

    expect(calls).toBe(2);
    expect(events.filter((event) => event.type === "context_usage")).toHaveLength(1);
  });

  it("does not retry after partial output reaches the caller", async () => {
    let calls = 0;
    const partialModel = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        calls++;
        yield { type: "text_chunk", text: "partial" };
        throw new Error("network temporary");
      },
    };

    const loop = new AgentLoop(createConfig({ modelProvider: partialModel, streamMaxRetries: 1 }));
    const events: AgentEvent[] = [];
    for await (const event of loop.run("Retry", "test-session")) events.push(event);

    expect(calls).toBe(1);
    expect(events.filter((event) => event.type === "text_chunk")).toHaveLength(1);
    expect(events.some((event) => event.type === "error" && event.message === "network temporary")).toBe(true);
  });

  it("codes a transport timeout before output after exhausting the configured retry", async () => {
    let calls = 0;
    const timeoutModel = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        calls++;
        throw new Error("The operation was aborted due to timeout");
      },
    };

    const loop = new AgentLoop(createConfig({ modelProvider: timeoutModel, streamMaxRetries: 1 }));
    const events: AgentEvent[] = [];
    for await (const event of loop.run("Retry", "timeout-before-output")) events.push(event);

    expect(calls).toBe(2);
    expect(events).toContainEqual({
      type: "error",
      code: "model_transport_timeout",
      message: "The operation was aborted due to timeout",
      step: 1,
      turnId: events[0]?.turnId,
    });
  });

  it("codes but does not retry a transport timeout after partial output", async () => {
    let calls = 0;
    const partialTimeoutModel = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        calls++;
        yield { type: "text_chunk", text: "partial" };
        yield { type: "error", message: "Stream chunk timeout: no data received for 60s" };
      },
    };

    const loop = new AgentLoop(createConfig({ modelProvider: partialTimeoutModel, streamMaxRetries: 1 }));
    const events: AgentEvent[] = [];
    for await (const event of loop.run("Retry", "timeout-after-output")) events.push(event);

    expect(calls).toBe(1);
    expect(events.filter((event) => event.type === "text_chunk")).toHaveLength(1);
    expect(events).toContainEqual({
      type: "error",
      code: "model_transport_timeout",
      message: "Stream chunk timeout: no data received for 60s",
      step: 1,
      turnId: events[0]?.turnId,
    });
  });

  it("keeps a provider error terminal when finalizing a repeated tool batch", async () => {
    const toolIterations = 4;
    const model = createMockModel();
    let request = 0;
    const error = { type: "error" as const, code: "MODEL_HTTP_500", message: "OpenAI API error 500: Fixture assertion failed" };
    model.streamChat = async function* (messages, options) {
      if (++request <= toolIterations) {
        const message = "unchanged";
        yield { type: "tool_call", toolCall: { id: `echo-${request}`, name: "echo", arguments: { message } } };
        yield { type: "text_done" };
        return;
      }
      expect(options?.tools).toBeUndefined();
      expect(messages.at(-1)?.name).toBe("__tool_cycle_finalization__");
      yield error;
    };
    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
      streamMaxRetries: 1,
    })).run("Inspect, then answer", "failed-finalization")) events.push(event);

    expect(request).toBe(toolIterations + 1);
    expect(events.filter(event => event.type === "tool_result")).toHaveLength(toolIterations);
    expect(events.filter(event => event.type === "done" || event.type === "error")).toEqual([
      { ...error, step: toolIterations + 1, turnId: events[0].turnId },
    ]);
  });

  it("allows 55 progressing tool iterations and then a final response", async () => {
    const requests: Array<{ options?: StreamOptions }> = [];
    let request = 0;
    const model = {
      ...createMockModel(),
      streamChat: async function* (_messages: Message[], options?: StreamOptions): AsyncIterable<StreamEvent> {
        requests.push({ options });
        request++;
        if (request <= 55) {
          yield { type: "tool_call", toolCall: { id: `tc${request}`, name: "echo", arguments: { message: `msg${request}` } } };
          yield { type: "text_done" };
          return;
        }
        yield { type: "text_chunk", text: "completed without an iteration cap" };
        yield { type: "text_done" };
      },
    };
    const events: AgentEvent[] = [];

    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
      toolExecutor: createMockToolRegistry(),
    })).run("Continue until complete", "unlimited-iterations")) events.push(event);

    expect(requests).toHaveLength(56);
    expect(requests.every(({ options }) => options?.tools?.some(tool => tool.name === "echo"))).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "completed without an iteration cap" });
  });

  it.each([
    ["successful", false],
    ["failed", true],
  ])("finalizes a repeated %s tool batch after one explicit cycle warning", async (_label, isError) => {
    const requests: Array<{ messages: Message[]; options?: StreamOptions }> = [];
    let request = 0;
    const model = {
      ...createMockModel(),
      streamChat: async function* (messages: Message[], options?: StreamOptions): AsyncIterable<StreamEvent> {
        requests.push({ messages, options });
        request++;
        if (!options?.tools?.length) {
          yield { type: "text_chunk", text: "final answer from existing evidence" };
          yield { type: "text_done" };
          return;
        }
        yield {
          type: "tool_call",
          toolCall: { id: `repeat-${request}`, name: "echo", arguments: { message: "unchanged" } },
        };
        yield { type: "text_done" };
      },
    };
    const executor = createMockToolRegistry();
    const execute = vi.spyOn(executor, "execute").mockImplementation(async () => ({
      toolCallId: "",
      content: isError ? "command failed" : "no matches",
      ...(isError ? { isError: true } : {}),
    }));
    const observations: Array<Record<string, unknown>> = [];
    const events: AgentEvent[] = [];

    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
      toolExecutor: executor,
      diagnosticObserver: (_sessionId, observation) => observations.push(observation as Record<string, unknown>),
    })).run("Inspect, then answer", `repeated-${isError ? "error" : "success"}`)) events.push(event);

    expect(execute).toHaveBeenCalledTimes(4);
    expect(requests).toHaveLength(5);
    expect(requests[3].options?.tools?.map((tool) => tool.name)).toContain("echo");
    expect(requests[3].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "__tool_cycle_warning__", content: expect.stringContaining("three consecutive times") }),
    ]));
    expect(requests[4].options?.tools).toBeUndefined();
    expect(requests[4].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "__tool_cycle_finalization__", content: expect.stringContaining("Do not call tools") }),
    ]));
    expect(observations).toContainEqual(expect.objectContaining({
      type: "repeated_tool_cycle",
      iteration: 4,
      identicalBatches: 4,
      tools: ["echo"],
    }));
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "final answer from existing evidence" });
  });

  it("does not treat same-argument polling with changing results as a cycle", async () => {
    const requests: Array<{ messages: Message[]; options?: StreamOptions }> = [];
    let request = 0;
    const model = {
      ...createMockModel(),
      streamChat: async function* (messages: Message[], options?: StreamOptions): AsyncIterable<StreamEvent> {
        requests.push({ messages, options });
        request++;
        if (request <= 5) {
          yield {
            type: "tool_call",
            toolCall: { id: `poll-${request}`, name: "echo", arguments: { message: "status" } },
          };
          yield { type: "text_done" };
          return;
        }
        yield { type: "text_chunk", text: "polling completed" };
        yield { type: "text_done" };
      },
    };
    const executor = createMockToolRegistry();
    let result = 0;
    const execute = vi.spyOn(executor, "execute").mockImplementation(async () => ({
      toolCallId: "",
      content: `status-${++result}`,
    }));
    const observations: Array<Record<string, unknown>> = [];
    const events: AgentEvent[] = [];

    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
      toolExecutor: executor,
      diagnosticObserver: (_sessionId, observation) => observations.push(observation as Record<string, unknown>),
    })).run("Wait for completion", "changing-poll-results")) events.push(event);

    expect(execute).toHaveBeenCalledTimes(5);
    expect(requests).toHaveLength(6);
    expect(requests.every(({ messages }) => messages.every((message) => message.name !== "__tool_cycle_warning__"))).toBe(true);
    expect(observations.some((observation) => observation.type === "repeated_tool_cycle")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "polling completed" });
  });

  it("allows stable-result polling when the model explains why another poll is necessary", async () => {
    const requests: Array<{ messages: Message[]; options?: StreamOptions }> = [];
    let request = 0;
    const model = {
      ...createMockModel(),
      streamChat: async function* (messages: Message[], options?: StreamOptions): AsyncIterable<StreamEvent> {
        requests.push({ messages, options });
        request++;
        if (request <= 5) {
          if (request === 4) {
            yield { type: "text_chunk", text: "The job is still running; polling again for completion." };
          }
          yield {
            type: "tool_call",
            toolCall: { id: `stable-poll-${request}`, name: "echo", arguments: { message: "status" } },
          };
          yield { type: "text_done" };
          return;
        }
        yield { type: "text_chunk", text: "polling completed" };
        yield { type: "text_done" };
      },
    };
    const executor = createMockToolRegistry();
    const execute = vi.spyOn(executor, "execute").mockResolvedValue({
      toolCallId: "",
      content: "still-running",
    });
    const observations: Array<Record<string, unknown>> = [];
    const events: AgentEvent[] = [];

    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
      toolExecutor: executor,
      diagnosticObserver: (_sessionId, observation) => observations.push(observation as Record<string, unknown>),
    })).run("Wait for completion", "explained-stable-polling")) events.push(event);

    expect(execute).toHaveBeenCalledTimes(5);
    expect(requests).toHaveLength(6);
    expect(requests[3].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: "__tool_cycle_warning__",
        content: expect.stringContaining("intentional polling or verification"),
      }),
    ]));
    expect(observations.some((observation) => observation.type === "repeated_tool_cycle")).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({
      type: "text_chunk",
      text: expect.stringContaining("still running"),
    }));
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: expect.stringContaining("polling completed") });
  });

  it("does not treat repeated public results with model-only observations as a cycle", async () => {
    const requests: Array<{ messages: Message[]; options?: StreamOptions }> = [];
    let request = 0;
    const model = {
      ...createMockModel(),
      streamChat: async function* (messages: Message[], options?: StreamOptions): AsyncIterable<StreamEvent> {
        requests.push({ messages, options });
        request++;
        if (request <= 5) {
          yield {
            type: "tool_call",
            toolCall: { id: `observe-${request}`, name: "echo", arguments: { message: "observe" } },
          };
          yield { type: "text_done" };
          return;
        }
        yield { type: "text_chunk", text: "observation completed" };
        yield { type: "text_done" };
      },
    };
    const executor = createMockToolRegistry();
    let observation = 0;
    const execute = vi.spyOn(executor, "execute").mockImplementation(async () => ({
      toolCallId: "",
      content: "observation captured",
      modelContent: `private-state-${++observation}`,
    }));
    const observations: Array<Record<string, unknown>> = [];
    const events: AgentEvent[] = [];

    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
      toolExecutor: executor,
      diagnosticObserver: (_sessionId, value) => observations.push(value as Record<string, unknown>),
    })).run("Observe until ready", "model-only-poll-results")) events.push(event);

    expect(execute).toHaveBeenCalledTimes(5);
    expect(requests).toHaveLength(6);
    expect(requests[5].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "__tool_observation__", content: expect.stringContaining("private-state-5") }),
    ]));
    expect(requests.every(({ messages }) => messages.every((message) => message.name !== "__tool_cycle_warning__"))).toBe(true);
    expect(observations.some((value) => value.type === "repeated_tool_cycle")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "observation completed" });
  });

  it.each(["completed", "steered", "aborted", "recheck"] as const)(
    "waits for progress in alternating live Bash polls and handles %s",
    async (outcome) => {
      const first = "11111111-1111-4111-8111-111111111111";
      const second = "22222222-2222-4222-8222-222222222222";
      const polls = [first, second, first, second, first];
      const history: Message[] = [];
      const registry = createMockToolRegistry();
      registry.getDefinitions = () => [{ name: "bash", description: "Bash", parameters: { type: "object" } }];
      const running = new Set([first, second]);
      let newResults = false;
      const background = {
        hasBackgroundWork: () => running.size > 0 || newResults,
        hasNewResults: () => newResults,
        takeResults: () => {
          if (!newResults) return [];
          newResults = false;
          return [first, second].map(id => ({ toolCallId: id, content: `Bash job ${id}: completed` }));
        },
        closeRun: vi.fn(async () => {}),
      };
      const execute = vi.spyOn(registry, "execute").mockImplementation(async (_name, args) => {
        const status = args.action === "cancel" ? "cancelled" : "running";
        if (status === "cancelled") running.delete(String(args.job_id));
        return {
          toolCallId: "",
          content: `Bash job ${args.job_id}: ${status}`,
          metadata: { jobId: args.job_id, status },
        };
      });
      let requests = 0;
      let waitingSince = 0;
      const model = createMockModel();
      model.streamChat = async function* (messages, options) {
        requests++;
        expect(options?.tools?.some(tool => tool.name === "bash")).toBe(true);
        if (requests <= polls.length) {
          yield { type: "tool_call", toolCall: { id: `poll-${requests}`, name: "bash", arguments: { action: "status", job_id: polls[requests - 1] } } };
        } else if ((outcome === "steered" || outcome === "recheck") && requests === polls.length + 1) {
          if (outcome === "steered") {
            expect(messages).toContainEqual(expect.objectContaining({ name: "__steer__", content: "Cancel the jobs" }));
          } else {
            expect(performance.now() - waitingSince).toBeGreaterThanOrEqual(9_900);
            expect(messages).toContainEqual(expect.objectContaining({ name: "__background_status_wait__" }));
          }
          for (const id of [first, second]) {
            yield { type: "tool_call", toolCall: { id: `cancel-${id}`, name: "bash", arguments: { action: "cancel", job_id: id } } };
          }
        } else {
          if (outcome === "completed") {
            for (const id of [first, second]) expect(messages).toContainEqual(expect.objectContaining({
              name: "__tool_observation__", content: expect.stringContaining(`Bash job ${id}: completed`),
            }));
          }
          yield { type: "text_chunk", text: "Handled background jobs" };
        }
        yield { type: "text_done" };
      };
      const agent = new AgentLoop(createConfig({
        modelProvider: model, toolRegistry: registry, toolExecutor: registry,
        sessionStore: { get: async () => ({ messages: history }), addMessage: async () => {} },
      }), undefined, undefined, background);
      const events: AgentEvent[] = [];
      let waits = 0;
      for await (const event of agent.run("Manage background jobs", "alternating-polls")) {
        events.push(event);
        if (event.type === "runtime_progress" && event.progressId === "ca-bash-wait") {
          waits++;
          waitingSince = performance.now();
          expect(requests).toBe(polls.length);
          if (outcome === "completed") {
            running.clear();
            newResults = true;
          } else if (outcome === "steered") {
            history.push({ role: "user", name: "__steer__", content: "Cancel the jobs" });
          } else if (outcome === "aborted") {
            agent.abort();
          }
        }
      }
      expect(waits).toBe(1);
      expect(execute.mock.calls.filter(([, args]) => args.action === "status")).toHaveLength(polls.length);
      expect(background.closeRun).toHaveBeenCalledOnce();
      if (outcome === "aborted") {
        expect(requests).toBe(polls.length);
        expect(events.at(-1)).toMatchObject({ type: "turn_aborted" });
      } else {
        expect(events.at(-1)).toMatchObject({ type: "done", finalText: "Handled background jobs" });
      }
    }, 15_000,
  );

  it("keeps progressing Bash status checks available to the model immediately", async () => {
    const jobId = "33333333-3333-4333-8333-333333333333";
    const registry = createMockToolRegistry();
    registry.getDefinitions = () => [{ name: "bash", description: "Bash", parameters: { type: "object" } }];
    let polls = 0;
    vi.spyOn(registry, "execute").mockImplementation(async () => {
      const status = ++polls < 6 ? "running" : "completed";
      return {
        toolCallId: "", content: `Bash job ${jobId}: ${status} (progress ${polls})`,
        metadata: { jobId, status },
      };
    });
    const background = {
      hasBackgroundWork: () => polls < 6,
      hasNewResults: () => false,
      takeResults: () => [],
      closeRun: vi.fn(async () => {}),
    };
    const model = createMockModel();
    model.streamChat = async function* () {
      if (polls < 6) {
        yield { type: "tool_call", toolCall: { id: `poll-${polls}`, name: "bash", arguments: { action: "status", job_id: jobId } } };
      } else {
        yield { type: "text_chunk", text: "Job completed" };
      }
      yield { type: "text_done" };
    };
    const agent = new AgentLoop(createConfig({
      modelProvider: model, toolRegistry: registry, toolExecutor: registry,
    }), undefined, undefined, background);
    const events: AgentEvent[] = [];
    for await (const event of agent.run("Check changing progress", "progressing-status")) events.push(event);
    expect(polls).toBe(6);
    expect(events.some(event => event.type === "runtime_progress" && event.progressId === "ca-bash-wait")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "Job completed" });
  });

  it("resumes a ready checkpoint after 55 iterations without replaying tools", async () => {
    const requests: Array<{ messages: Message[]; options?: StreamOptions }> = [];
    const model = {
      ...createMockModel(),
      streamChat: async function* (messages: Message[], options?: StreamOptions): AsyncIterable<StreamEvent> {
        requests.push({ messages, options });
        yield { type: "text_chunk", text: "recovered final answer" };
        yield { type: "text_done" };
      },
    };
    const executor = createMockToolRegistry();
    const execute = vi.spyOn(executor, "execute");
    const savedPhases: string[] = [];
    const events: AgentEvent[] = [];

    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
      toolExecutor: executor,
      runCheckpointStore: {
        load: async () => ({
          schema: 1,
          sessionId: "restored-after-iterations",
          input: "Inspect, then answer",
          workingDirectory: "/tmp",
          messages: [
            { role: "system", content: "You are a helpful assistant." },
            { role: "user", content: "Inspect, then answer" },
            {
              role: "assistant",
              content: "",
              toolCalls: [{ id: "tc10", name: "echo", arguments: { message: "last" } }],
            },
            { role: "tool", toolCallId: "tc10", name: "echo", content: "echo: last" },
          ],
          iteration: 55,
          phase: "ready",
          pendingToolIds: [],
        }),
        save: async (checkpoint) => { savedPhases.push(checkpoint.phase); },
      },
    })).run("Inspect, then answer", "restored-after-iterations")) events.push(event);

    expect(execute).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(requests[0].options?.tools?.map(tool => tool.name)).toContain("echo");
    expect(requests[0].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "tool", toolCallId: "tc10", content: "echo: last" }),
    ]));
    expect(savedPhases).toContain("completed");
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "recovered final answer" });
  });

  it("completes naturally after the requested tool call", async () => {
    const requests: Array<{ messages: Message[]; options?: StreamOptions }> = [];
    let request = 0;
    const model = {
      ...createMockModel(),
      streamChat: async function* (messages: Message[], options?: StreamOptions): AsyncIterable<StreamEvent> {
        requests.push({ messages, options });
        request++;
        if (request === 1) {
          yield { type: "tool_call", toolCall: { id: "tc1", name: "echo", arguments: { message: "needed" } } };
          yield { type: "text_done" };
          return;
        }
        yield { type: "text_chunk", text: "completed normally" };
        yield { type: "text_done" };
      },
    };
    const events: AgentEvent[] = [];

    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
    })).run("One check", "normal-completion")) events.push(event);

    expect(requests).toHaveLength(2);
    expect(requests[1].options?.tools?.map((tool) => tool.name)).toContain("echo");
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "completed normally" });
  });

  it("does not execute tool calls emitted during the tool-disabled finalization request", async () => {
    const loopingModel = {
      ...createMockModel(),
      callCount: 0,
      streamChat: async function* (this: { callCount: number }, _messages: Message[], options?: StreamOptions): AsyncIterable<StreamEvent> {
        // Always returns a tool call to force looping
        if (this.callCount === 4) expect(options?.tools).toBeUndefined();
        yield {
          type: "tool_call",
          toolCall: { id: `tc${this.callCount}`, name: "echo", arguments: { message: "unchanged" } },
        };
        yield { type: "text_done" };
        this.callCount++;
      },
    };

    const loop = new AgentLoop(createConfig({ modelProvider: loopingModel }));
    const execute = vi.spyOn(loopingModel, "streamChat");
    const events: AgentEvent[] = [];

    for await (const event of loop.run("Loop", "test-session")) {
      events.push(event);
    }

    const toolCalls = events.filter((e) => e.type === "tool_call");
    expect(execute).toHaveBeenCalledTimes(5);
    expect(toolCalls).toHaveLength(4);
    expect(events.filter((e) => e.type === "tool_result")).toHaveLength(4);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "Stopped after repeated identical tool results", result: { reason: "tool_cycle" } });
  });

  it("should handle model errors gracefully", async () => {
    const errorModel = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        yield { type: "error", message: "API error" };
      },
    };

    const loop = new AgentLoop(createConfig({ modelProvider: errorModel }));
    const events: AgentEvent[] = [];

    for await (const event of loop.run("test", "test-session")) {
      events.push(event);
    }

    const errorEvents = events.filter((e) => e.type === "error");
    expect(errorEvents.length).toBeGreaterThan(0);
  });

  it("preserves structured provider error codes for Harness classification", async () => {
    const errorModel = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        yield { type: "error", code: "desktop_offline", message: "desktop unavailable" };
      },
    };
    const events: AgentEvent[] = [];

    for await (const event of new AgentLoop(createConfig({ modelProvider: errorModel })).run("test", "test-session")) {
      events.push(event);
    }

    expect(events).toContainEqual({
      type: "error", code: "desktop_offline", message: "desktop unavailable", step: 1, turnId: events[0]?.turnId,
    });
  });

  it("should retry an empty model stream once and recover", async () => {
    let calls = 0;
    const recoveringModel = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        calls++;
        if (calls === 1) {
          yield { type: "text_done" };
          return;
        }
        yield { type: "text_chunk", text: "Recovered" };
        yield { type: "text_done" };
      },
    };

    const loop = new AgentLoop(createConfig({ modelProvider: recoveringModel, streamMaxRetries: 0 }));
    const events: AgentEvent[] = [];

    for await (const event of loop.run("test", "test-session")) {
      events.push(event);
    }

    expect(calls).toBe(2);
    expect(events.some((e) => e.type === "text_chunk" && e.text === "Recovered")).toBe(true);
    expect(events.filter((e) => e.type === "text_done")).toHaveLength(1);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.at(-1)?.type).toBe("done");
  });

  it("maps model reasoning to one stable reasoning item before answer text", async () => {
    const reasoningModel = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        yield { type: "reasoning_delta", text: "Inspect " };
        yield { type: "reasoning_delta", text: "the request" };
        yield { type: "text_chunk", text: "Answer" };
        yield { type: "text_done" };
      },
    };
    const events: AgentEvent[] = [];

    for await (const event of new AgentLoop(createConfig({ modelProvider: reasoningModel })).run("test", "reasoning-session")) {
      events.push(event);
    }

    const reasoning = events.filter((event): event is Extract<AgentEvent, { type: "reasoning_summary_delta" }> =>
      event.type === "reasoning_summary_delta");
    expect(reasoning).toHaveLength(2);
    expect(new Set(reasoning.map((event) => event.itemId)).size).toBe(1);
    expect(reasoning.map((event) => event.delta).join("")).toBe("Inspect the request");
    expect(events.some((event) => event.type === "text_chunk" && event.text === "Answer")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "Answer" });
  });

  it("does not count reasoning-only streams as successful output", async () => {
    let calls = 0;
    const reasoningOnlyModel = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        calls++;
        yield { type: "reasoning_delta", text: `attempt-${calls}` };
        yield { type: "text_done" };
      },
    };
    const events: AgentEvent[] = [];

    for await (const event of new AgentLoop(createConfig({ modelProvider: reasoningOnlyModel })).run("test", "reasoning-only-session")) {
      events.push(event);
    }

    expect(calls).toBe(2);
    expect(events.filter((event) => event.type === "reasoning_summary_delta")).toHaveLength(2);
    expect(events.some((event) => event.type === "error" && event.message === "Model stream ended without producing a response after retry")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "" });
  });

  it("does not save a completed checkpoint after a reasoning truncation error", async () => {
    const phases: string[] = [];
    const truncatedModel = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        yield { type: "reasoning_delta", text: "unfinished" };
        yield { type: "error", message: "输出被截断" };
      },
    };
    const events: AgentEvent[] = [];

    for await (const event of new AgentLoop(createConfig({
      modelProvider: truncatedModel,
      runCheckpointStore: {
        load: async () => null,
        save: async (checkpoint) => { phases.push(checkpoint.phase); },
        clear: async () => {},
      },
    })).run("test", "truncated-reasoning-session")) events.push(event);

    expect(phases).not.toContain("completed");
    expect(events.some((event) => event.type === "error" && event.message === "输出被截断")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "" });
  });

  it("should abort before retrying an empty model stream when cancelled during backoff", async () => {
    let calls = 0;
    const emptyModel = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        calls++;
        yield { type: "text_done" };
      },
    };

    const loop = new AgentLoop(createConfig({ modelProvider: emptyModel }));
    const events: AgentEvent[] = [];

    for await (const event of loop.run("test", "test-session")) {
      events.push(event);
      if (event.type === "thinking" && event.message.startsWith("Retrying")) {
        loop.abort();
      }
    }

    expect(calls).toBe(1);
    expect(events.some((e) => e.type === "turn_aborted")).toBe(true);
  });

  it("should surface an error when the empty model stream persists after retry", async () => {
    let calls = 0;
    const emptyModel = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        calls++;
        yield { type: "text_done" };
      },
    };

    const loop = new AgentLoop(createConfig({ modelProvider: emptyModel }));
    const events: AgentEvent[] = [];

    for await (const event of loop.run("test", "test-session")) {
      events.push(event);
    }

    expect(calls).toBe(2);
    expect(events.some((e) => e.type === "error" && e.message === "Model stream ended without producing a response after retry")).toBe(true);
    expect(events.at(-1)?.type).toBe("done");
  });

  it("should stop loop when aborted mid-run", async () => {
    let calls = 0;
    const loopingModel = {
      ...createMockModel(),
      streamChat: async function* (): AsyncIterable<StreamEvent> {
        calls++;
        // Always return a tool call to keep the loop going
        yield {
          type: "tool_call",
          toolCall: { id: `tc${calls}`, name: "echo", arguments: { message: `msg${calls}` } },
        };
        yield { type: "text_done" };
      },
    };

    const loop = new AgentLoop(createConfig({ modelProvider: loopingModel }));
    const events: AgentEvent[] = [];

    for await (const event of loop.run("test", "test-session")) {
      events.push(event);
      // Abort after the tool result comes back (after first full iteration)
      if (event.type === "tool_result") {
        loop.abort();
      }
    }

    // Abort should stop the loop before another tool batch runs.
    const toolCalls = events.filter((e) => e.type === "tool_call");
    expect(toolCalls.length).toBeLessThan(3);

    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent).toBeDefined();
  });
});

describe('private Harness context observer', () => {
  it('observes the actual request context without changing public events or propagating observer failure', async () => {
    const observations: unknown[] = [];
    const agent = new AgentLoop(createConfig({ diagnosticObserver: (sessionId, observation) => {
      expect(sessionId).toBe('diagnostic-session'); observations.push(observation); throw new Error('storage unavailable');
    } }));
    const events: AgentEvent[] = [];
    for await (const event of agent.run('keep user constraint', 'diagnostic-session')) events.push(event);
    expect(observations).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'request_context', iteration: 1,
      messages: expect.arrayContaining([expect.objectContaining({ preview: 'keep user constraint' })]) })]));
    expect(events.some(event => event.type === 'done')).toBe(true);
    expect(events.some(event => event.type === 'error')).toBe(false);
  });
});

describe('turn boundaries and finishTurn', () => {
  it('stamps a shared turnId and the current step on tool and text events', async () => {
    const model = createMockModel();
    let request = 0;
    model.streamChat = async function* () {
      request++;
      if (request === 1) {
        yield { type: "text_chunk", text: "working" };
        yield { type: "tool_call", toolCall: { id: "turn-tc", name: "echo", arguments: { message: "hi" } } };
      } else {
        yield { type: "text_chunk", text: "DONE" };
      }
    };
    const turnId = "run-turn-test";
    const events: AgentEvent[] = [];
    const agent = new AgentLoop(createConfig({ modelProvider: model }));
    for await (const event of agent.run("test", "turn-session", undefined, { turnId })) {
      events.push(event);
    }

    expect(events.filter(e => e.type === "turn_start" || e.type === "turn_end")).toEqual([
      { type: "turn_start", turnId, sessionId: "turn-session" },
      { type: "turn_end", turnId, sessionId: "turn-session" },
    ]);
    expect(events[0]?.type).toBe("turn_start");
    expect(events.slice(-2).map(e => e.type)).toEqual(["turn_end", "done"]);
    expect(events.every(e => e.turnId === turnId)).toBe(true);
    expect(events.filter(e => e.type === "text_chunk").map(e => e.step)).toEqual([1, 2]);
    expect(events.filter(e => e.type === "tool_call" || e.type === "tool_result").map(e => e.step))
      .toEqual([1, 1]);
  });

  it('honors cancellation immediately after turn_start', async () => {
    const model = createMockModel();
    const streamChat = vi.spyOn(model, "streamChat");
    const agent = new AgentLoop(createConfig({ modelProvider: model }));
    const events: AgentEvent[] = [];
    for await (const event of agent.run("test", "early-abort")) {
      events.push(event);
      if (event.type === "turn_start") agent.abort();
    }
    expect(events.map(event => event.type)).toEqual(["turn_start", "turn_end", "turn_aborted"]);
    expect(streamChat).not.toHaveBeenCalled();
  });

  it('ends a turn when context assembly throws', async () => {
    const contextAssembler = createMockContextAssembler();
    vi.spyOn(contextAssembler, "assemble").mockRejectedValue(new Error("context unavailable"));
    const agent = new AgentLoop(createConfig({ contextAssembler }));
    const events: AgentEvent[] = [];
    const run = async () => {
      for await (const event of agent.run("test", "bad-context")) events.push(event);
    };
    await expect(run()).rejects.toThrow("context unavailable");
    expect(events.map(event => event.type)).toEqual(["turn_start", "turn_end"]);
    expect(events[1]?.turnId).toBe(events[0]?.turnId);
  });

  it('does not change natural completion when finishTurn returns end or undefined', async () => {
    const endHook = vi.fn(async (_ctx: AgentTurnContext) => ({ action: "end" as const }));
    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({
      modelProvider: createMockModel(),
      finishTurn: endHook,
    })).run("test", "end-session")) events.push(event);
    expect(endHook).toHaveBeenCalledTimes(1);
    expect(endHook.mock.calls[0][0]).toMatchObject({ sessionId: "end-session", toolCallCount: 0 });
    expect(events.filter((e) => e.type === "turn_start")).toHaveLength(1);
    expect(events.filter((e) => e.type === "turn_end")).toHaveLength(1);
    expect(events.find((e) => e.type === "done")).toBeDefined();
  });

  it('passes each continued response to the model once and accumulates the final text', async () => {
    const model = createMockModel();
    const prompts: string[][] = [];
    const replies = ["first", "second", "third"];
    model.streamChat = async function* (messages) {
      prompts.push(messages.filter(message => message.role === "assistant").map(message => message.content));
      yield { type: "text_chunk", text: replies[prompts.length - 1]! };
    };
    const hook = vi.fn(async (context: AgentTurnContext) =>
      context.step < replies.length ? { action: "continue" as const } : undefined);
    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
      finishTurn: hook,
    })).run("test", "continue-session")) events.push(event);

    expect(prompts).toEqual([[], ["first"], ["first", "second"]]);
    expect(hook.mock.calls.map(([context]) => [context.step, context.finalText]))
      .toEqual([[1, "first"], [2, "second"], [3, "third"]]);
    expect(events.filter((e) => e.type === "turn_start")).toHaveLength(1);
    expect(events.filter((e) => e.type === "turn_end")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "firstsecondthird", step: 3 });
  });

  it('can cancel while finishTurn is still pending', async () => {
    const hook = vi.fn((_context: AgentTurnContext) => {
      queueMicrotask(() => agent.abort());
      return new Promise<never>(() => {});
    });
    const agent = new AgentLoop(createConfig({ finishTurn: hook }));
    const events: AgentEvent[] = [];
    for await (const event of agent.run("test", "hook-abort")) events.push(event);
    expect(hook.mock.calls[0]?.[0].signal.aborted).toBe(true);
    expect(events.slice(-2).map(event => event.type)).toEqual(["turn_end", "turn_aborted"]);
    expect(events.some(event => event.type === "done")).toBe(false);
  });

  it('survives a throwing finishTurn hook and still completes', async () => {
    const hook = vi.fn(async () => { throw new Error("hook failed"); });
    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({
      modelProvider: createMockModel(),
      finishTurn: hook,
    })).run("test", "throw-session")) events.push(event);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === "done")).toBe(true);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.filter((e) => e.type === "turn_end")).toHaveLength(1);
  });

  it('allows finishTurn continuations until the hook finishes', async () => {
    const model = createMockModel();
    let request = 0;
    model.streamChat = async function* () {
      request++;
      yield { type: "text_chunk", text: `answer-${request}` };
    };
    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({
      modelProvider: model,
      finishTurn: async () => request < 35 ? { action: "continue" as const } : undefined,
    })).run("test", "limit-session")) events.push(event);
    expect(request).toBe(35);
    expect(events.some((e) => e.type === "done")).toBe(true);
    expect(events.filter((e) => e.type === "turn_end")).toHaveLength(1);
  });
});

describe("AgentLoop tool cancellation listener lifetime", () => {
  it.each(["success", "error"] as const)("releases listeners after settled %s batches", async (outcome) => {
    const model = createMockModel();
    let request = 0;
    let signal: AbortSignal | undefined;
    const counts: number[] = [];
    model.streamChat = async function* () {
      if (signal) counts.push(getEventListeners(signal, "abort").length);
      if (request++ < 12) {
        yield { type: "tool_call", toolCall: { id: `call-${request}`, name: "echo", arguments: { message: String(request) } } };
      } else {
        yield { type: "text_chunk", text: "completed" };
      }
    };
    const executor = createMockToolRegistry();
    executor.execute = async (_name, _args, ctx) => {
      signal = ctx.signal;
      if (outcome === "error") throw new Error("fixture failure");
      return { toolCallId: "", content: "fixture result" };
    };
    const events: AgentEvent[] = [];
    for await (const event of new AgentLoop(createConfig({ modelProvider: model, toolExecutor: executor })).run("fixture", "listeners")) events.push(event);
    expect(counts).toHaveLength(12);
    expect(counts).toEqual(Array(12).fill(0));
    expect(getEventListeners(signal!, "abort")).toHaveLength(0);
    expect(events.filter(event => event.type === "tool_result")).toHaveLength(12);
    expect(events.at(-1)).toMatchObject({ type: "done", finalText: "completed" });
  });

  it("still cancels an unresolved tool and releases its listener", async () => {
    const model = createMockModel();
    model.streamChat = async function* () {
      yield { type: "tool_call", toolCall: { id: "pending", name: "echo", arguments: {} } };
    };
    const executor = createMockToolRegistry();
    let signal: AbortSignal | undefined;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    executor.execute = async (_name, _args, ctx) => {
      signal = ctx.signal;
      started();
      return new Promise<ToolResult>(() => {});
    };
    const loop = new AgentLoop(createConfig({ modelProvider: model, toolExecutor: executor }));
    const events: AgentEvent[] = [];
    const run = (async () => { for await (const event of loop.run("fixture", "pending")) events.push(event); })();
    await ready;
    expect(getEventListeners(signal!, "abort")).toHaveLength(1);
    loop.abort();
    await run;
    expect(signal!.aborted).toBe(true);
    expect(getEventListeners(signal!, "abort")).toHaveLength(0);
    expect(events.some(event => event.type === "turn_aborted")).toBe(true);
    expect(events.some(event => event.type === "tool_result")).toBe(false);
  });
});

it("recovers the original user request after an invalid checkpoint and a failed retry without saving a new checkpoint", async () => {
  const broken = '<dots_function_call>:\n<invoke name="bash">';
  const history: Message[] = [
    { role: "user", content: "AI 日报和优惠监控" },
    { role: "assistant", content: "", toolCalls: [{ id: "a", name: "echo", arguments: { text: "x".repeat(50000) } }] },
    { role: "tool", content: "old result", toolCallId: "a" },
    { role: "user", name: "__compaction_checkpoint__", content: JSON.stringify({ summary: broken, recentMessages: [] }) },
    { role: "user", content: "要做两个长期 Bot" },
  ];
  const assembler = createMockContextAssembler();
  const assemble = assembler.assemble.bind(assembler);
  assembler.assemble = async input => ({ ...await assemble(input), messages: input.history });
  const model = createMockModel();
  model.countRequestTokens = async messages => estimateRequestTokens(messages);
  let sent: Message[] = [];
  let attempts = 0;
  model.streamChat = async function* (messages) {
    if (messages[0].content.includes("summarizing a conversation")) {
      attempts++;
      yield { type: "text_chunk", text: broken };
    } else {
      sent = messages;
      yield { type: "text_chunk", text: "ok" };
    }
    yield { type: "text_done" };
  };
  const store = { get: async () => ({ messages: history }), addMessage: vi.fn() };
  const agent = new AgentLoop(createConfig({
    contextAssembler: assembler, modelProvider: model, sessionStore: store, maxTokens: 8192,
  }));
  for await (const event of agent.run("要做两个长期 Bot", "recovery")) expect(event.type).not.toBe("error");
  expect(attempts).toBe(1);
  expect(sent.slice(1)).toEqual([history[0], history.at(-1)]);
  expect(store.addMessage).not.toHaveBeenCalled();
});

it("retains original user references when even tool-free dialogue overflows after failed compaction", async () => {
  const history: Message[] = [
    { role: "user", content: "最初需求" },
    { role: "assistant", content: "尚未发布。" + "x".repeat(50000) },
    { role: "user", content: "按新要求调整" },
    { role: "assistant", content: "y".repeat(50000) },
    { role: "user", content: "进度如何" },
  ];
  const assembler = createMockContextAssembler();
  const assemble = assembler.assemble.bind(assembler);
  assembler.assemble = async input => ({ ...await assemble(input), messages: input.history });
  const model = createMockModel();
  model.countRequestTokens = async messages => estimateRequestTokens(messages);
  let sent: Message[] = [];
  model.streamChat = async function* (messages) {
    if (messages[0].content.includes("summarizing a conversation")) throw new Error("interrupted");
    sent = messages;
    yield { type: "text_chunk", text: "ok" };
    yield { type: "text_done" };
  };
  const store = { get: async () => ({ messages: history }), addMessage: vi.fn() };
  const agent = new AgentLoop(createConfig({
    contextAssembler: assembler, modelProvider: model, sessionStore: store, maxTokens: 8192,
  }));
  for await (const event of agent.run("进度如何", "oversized")) expect(event.type).not.toBe("error");
  expect(sent[1].content).toContain('[Q1] User: "最初需求"');
  expect(sent[1].content).toContain('[Q2] User: "按新要求调整"');
  expect(sent.at(-1)).toEqual(history.at(-1));
  expect(store.addMessage).not.toHaveBeenCalled();
});
