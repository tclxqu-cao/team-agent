import type {
  AgentConfig, IAgentLoop, ITool, MemoryScopeRef, ReasoningEffort, RemoteToolStore, SkillMeta, ToolExecutionPolicy,
} from "@agent/core";
import { memoryScopesForRun } from "../../domain/memory/scopes.js";
import { ToolRegistry } from "../../domain/tool/ToolRegistry.js";
import type { ToolPermissionGate } from "../../domain/tool/ToolPermissionGate.js";
import { describeRemoteTool, RemoteProjectActionTool } from "../../infrastructure/tools/builtin/execution/RemoteProjectActionTool.js";
import { CaHostRun } from "./client.js";
import type { HostInvoke, HostRun } from "../protocol/host-run.js";

type RunOptions = Omit<HostRun, "sessionId" | "input" | "images" | "tools" | "skills" | "disabledSkills">;
type ModelOptions = Omit<NonNullable<HostRun["model"]>, "provider">;
type Observer = NonNullable<AgentConfig["diagnosticObserver"]>;

/** Collects gateway-owned settings and capabilities for one RPC run. */
export class CaRunPlan {
  private readonly options: RunOptions = {
    cwd: process.cwd(), skillFiles: [], readHistory: false, readMemory: false, authorize: false, observe: false,
  };
  private readonly tools = new ToolRegistry();
  private readonly skills = new Map<string, SkillMeta>();
  private readonly disabledSkills = new Set<string>();
  private history?: AgentConfig["sessionStore"];
  private memory?: AgentConfig["memoryStore"];
  private memoryScopes: MemoryScopeRef[] = [];
  private gate?: Pick<ToolPermissionGate, "authorize">;
  private observer?: Observer;
  private remote?: { store: RemoteToolStore; projectId: string };

  withWorkingDirectory(cwd: string): this { this.options.cwd = cwd; return this; }
  withModel(provider: string, model: ModelOptions): this { this.options.model = { ...model, provider }; return this; }
  withMaxTokens(value: number): this { this.options.maxTokens = value; return this; }
  withMaxOutputTokens(value?: number): this { this.options.maxOutputTokens = value; return this; }
  withSystemPrompt(value?: string): this { this.options.systemPrompt = value; return this; }
  withSkillsDirectory(value: string): this { this.options.skillsDirectory = value; return this; }
  withSkillFile(value: string): this { this.options.skillFiles.push(value); return this; }
  withActivatedSkills(value: string[]): this { this.options.activatedSkills = value; return this; }
  withSemanticSkillMatching(value: boolean): this { this.options.semanticSkillMatching = value; return this; }
  withReasoningEffort(value: ReasoningEffort): this { this.options.reasoningEffort = value; return this; }
  withToolExecutionPolicy(value?: ToolExecutionPolicy): this { this.options.toolExecutionPolicy = value; return this; }

  withEnabledTools(value: string[]): this {
    this.options.enabledTools = value.length ? value : null;
    this.options.exactTools = false;
    return this;
  }

  withExactEnabledTools(value: string[] | null): this {
    this.options.enabledTools = value;
    this.options.exactTools = true;
    return this;
  }

  withEnabledSkills(value: string[]): this { return this.withExactEnabledSkills(value.length ? value : null); }
  withExactEnabledSkills(value: string[] | null): this { this.options.enabledSkills = value; return this; }

  withSessionStore(value: AgentConfig["sessionStore"]): this {
    this.history = value;
    this.options.readHistory = Boolean(value);
    return this;
  }

  withMemoryStore(value: AgentConfig["memoryStore"]): this {
    this.memory = value;
    this.options.readMemory = true;
    return this;
  }

  /** Extra memory scopes for this run; the project scope is implied by the working directory. */
  withMemoryScope(value: MemoryScopeRef): this {
    this.memoryScopes = [
      ...this.memoryScopes.filter((scope) => scope.scope !== value.scope || scope.scopeId !== value.scopeId),
      value,
    ];
    return this;
  }

  withToolPermissionGate(value: Pick<ToolPermissionGate, "authorize">): this {
    this.gate = value;
    this.options.authorize = true;
    return this;
  }

  withDiagnosticObserver(value: Observer): this {
    this.observer = value;
    this.options.observe = true;
    return this;
  }

  withRemoteToolStore(store: RemoteToolStore, projectId = process.env.AGENT_PROJECT_ID ?? "default"): this {
    this.remote = { store, projectId };
    return this;
  }

  withTool(tool: ITool): this { this.tools.register(tool); return this; }

  getToolRegistry() { return this.tools; }

  getSkillRegistry() {
    return {
      register: (skill: SkillMeta) => {
        this.skills.set(skill.name, skill);
        this.disabledSkills.delete(skill.name);
      },
      unregister: (name: string) => {
        this.skills.delete(name);
        this.disabledSkills.add(name);
      },
    };
  }

  async build(): Promise<IAgentLoop> {
    const initialTools = new Set(this.tools.getAll().map(tool => tool.name));
    let ports: ReturnType<CaRunPlan["createPorts"]> | undefined;
    return new CaHostRun((input, sessionId, images, attachments) => {
      ports = this.createPorts(sessionId);
      return {
        ...this.options, input, sessionId, images, attachments,
        memoryScopes: this.memoryScopes,
        systemPrompt: ports.systemPrompt,
        tools: ports.tools.getAll().map(({ name, description, parameters, authorization, networkAccess }) =>
          ({
            name, description, parameters, authorization, networkAccess,
            late: !initialTools.has(name) && name !== "remote_project_action",
          })),
        skills: [...this.skills.values()],
        disabledSkills: [...this.disabledSkills],
      };
    }, (call, signal) => ports!.invoke(call, signal));
  }

  /** Narrowest first: this session, then whatever the caller declared, then the project. */
  private resolveMemoryScopes(sessionId: string): MemoryScopeRef[] {
    return memoryScopesForRun({
      projectRoot: this.options.cwd,
      sessionId,
      extra: this.memoryScopes,
    });
  }

  private createPorts(sessionId: string) {
    const workingDirectory = this.options.cwd;
    const tools = new ToolRegistry();
    for (const tool of this.tools.getAll()) tools.register(tool);
    let systemPrompt = this.options.systemPrompt;
    if (this.remote) {
      const { store, projectId } = this.remote;
      tools.register(new RemoteProjectActionTool({ store, projectId }));
      const defined = store.listEnabledTools(projectId);
      if (defined.length) systemPrompt = [systemPrompt, ["可用远程项目工具：", ...defined.map(describeRemoteTool)].join("\n")].filter(Boolean).join("\n\n");
    }
    return {
      systemPrompt, tools,
      invoke: async (call: HostInvoke, signal: AbortSignal) => {
        const context = { sessionId, workingDirectory, signal };
        switch (call.operation) {
          case "session": {
            const history = await this.history?.get(sessionId);
            return history ? { messages: history.messages } : null;
          }
          case "append": await this.history?.addMessage(sessionId, call.input); return null;
          case "memory": {
            if (process.env.AGENTROAM_MEMORY_AUTO_RECALL === "0") return "";
            return this.memory?.generateContext(call.input.query, call.input.maxTokens, {
              scopes: call.input.scopes ?? this.resolveMemoryScopes(sessionId),
            });
          }
          case "authorize": return this.gate?.authorize(call.input.tool, call.input.args, context);
          case "observe": this.observer?.(sessionId, call.input); return null;
          case "tool": {
            const tool = tools.get(call.input.name);
            if (!tool) throw new Error("CA requested an unregistered host tool");
            if (!tool.schema.safeParse(call.input.args).success) {
              const hint = tool.argumentHint?.(call.input.args);
              const content = "Invalid arguments for " + tool.name + (hint ? ". " + hint : "");
              return { toolCallId: "", content, isError: true };
            }
            return tool.execute(call.input.args, context);
          }
        }
      },
    };
  }
}
