import { arch, release, type } from 'node:os';
import { join } from 'node:path';
import {
  SkillLoader,
  type AgentConfig,
  type FinishTurn,
  type IAgentLoop,
  type IContextLoader,
  type IModelProvider,
  type ITool,
  type IToolExecutor,
  type MemoryScopeRef,
  type RemoteToolStore,
  type ToolExecutionPolicy,
} from '@agent/core';
import { memoryScopesForRun } from '../domain/memory/scopes.js';
import { PermissionAwareToolExecutor, type ToolPermissionGate } from '../domain/tool/ToolPermissionGate.js';
import { PolicyAwareToolExecutor } from '../infrastructure/tools/policy-executor.js';
import { AgentFactory } from '../application/run/AgentFactory.js';
import { ToolRegistry } from '../domain/tool/ToolRegistry.js';
import {
  BashTool,
  registerBuiltinTools,
  RemoteProjectActionTool,
  SkillDiscoverTool,
  SkillLoadTool,
} from '../infrastructure/tools/builtin/index.js';
import { SkillRegistry } from '../domain/skill/SkillRegistry.js';
import { ContextLoader } from '../infrastructure/filesystem/ContextLoader.js';
import { ContextAssembler } from '../domain/context/ContextAssembler.js';
import { FileSystemMemoryStore } from '../infrastructure/persistence/FileSystemMemoryStore.js';
import { ModelRegistry, type ProviderType } from './ModelRegistry.js';
import { describeRemoteTool } from '../infrastructure/tools/builtin/execution/RemoteProjectActionTool.js';
import { ToolOutputStore } from '../infrastructure/persistence/tool-output.js';
import { SessionHistoryTool } from '../infrastructure/tools/builtin/context/SessionHistoryTool.js';

const hostOperatingSystem = `${type()} ${release()} (${arch()})`;

export class AgentBuilder {
  private workingDirectory = process.cwd();
  private toolOutputs = new ToolOutputStore();
  private diagnosticObserver: AgentConfig["diagnosticObserver"];

  withDiagnosticObserver(observer: AgentConfig["diagnosticObserver"]): this {
    this.diagnosticObserver = observer;
    return this;
  }
  private finishTurn: FinishTurn | undefined;

  /** Optional turn-boundary strategy invoked before a natural completion. */
  withFinishTurn(hook: FinishTurn): this {
    this.finishTurn = hook;
    return this;
  }
  private runCheckpointStore: import('@agent/core').IRunCheckpointStore | undefined;

  withRunCheckpointStore(store: import('@agent/core').IRunCheckpointStore): this {
    this.runCheckpointStore = store;
    return this;
  }
  private modelProvider: IModelProvider | null = null;
  private modelRegistry = new ModelRegistry();
  private toolRegistry = new ToolRegistry();
  private customTools: ITool[] = [];
  private skillLoader = new SkillLoader();
  private skillRegistry = new SkillRegistry(this.skillLoader);
  private contextLoader: IContextLoader = new ContextLoader();
  private memoryStore: AgentConfig["memoryStore"] | null = null;
  private memoryScopes: MemoryScopeRef[] = [];
  private maxTokens = 100_000;
  private maxOutputTokens: number | undefined;
  private systemPrompt: string | undefined;
  private skillsDir: string | undefined;
  private skillFiles: string[] = [];
  private pluginsDir: string | undefined;
  private sessionStore: AgentConfig["sessionStore"];
  private remoteToolStore: RemoteToolStore | undefined;
  private projectId = process.env.AGENT_PROJECT_ID ?? "default";
  private compactThreshold: number | undefined;
  /** If set, only these tool names are registered (others are skipped). Empty = all tools. */
  private enabledTools: string[] | null = null;
  /** Legacy sessions admit tools registered after build; exact policies do not. */
  private allowUnlistedDynamicTools = true;
  /** If set, only these skill names are registered (others are skipped). Empty = all skills. */
  private enabledSkills: string[] | null = null;
  /** Skills that must be active in the next built loop. */
  private activatedSkills: string[] = [];
  /** Use the model to find a skill when local triggers do not match. */
  private semanticSkillMatching = true;
  private skillDiscoveryEnabled = true;
  /** Reasoning intensity for main-loop requests. undefined/"off" = provider default. */
  private reasoningEffort: import("@agent/core").ReasoningEffort | undefined;
  private toolPermissionGate: Pick<ToolPermissionGate, "authorize"> | undefined;
  private toolExecutionPolicy: ToolExecutionPolicy | undefined;
  /** Last-mile decorator applied to the composed executor (after the permission gate). */
  private toolExecutorDecorator: ((executor: IToolExecutor) => IToolExecutor) | undefined;

  withWorkingDirectory(path: string): this {
    this.workingDirectory = path;
    return this;
  }

  withDataDirectory(directory: string): this {
    this.toolOutputs = new ToolOutputStore(join(directory, "tool-output"));
    return this;
  }

  withModelProvider(provider: IModelProvider): this {
    this.modelProvider = provider;
    this.modelRegistry.register(provider);
    return this;
  }

  withModel(providerId: string, config: {
    apiKey: string;
    baseUrl?: string;
    modelId: string;
    timeoutMs?: number;
  }): this {
    this.modelProvider = this.modelRegistry.createAndRegister(
      providerId as ProviderType,
      config,
    );
    return this;
  }


  withMaxTokens(n: number): this {
    this.maxTokens = n;
    return this;
  }

  withMaxOutputTokens(n: number | undefined): this {
    this.maxOutputTokens = n;
    return this;
  }

  withSystemPrompt(prompt: string | undefined): this {
    this.systemPrompt = prompt;
    return this;
  }

  withSkillsDirectory(dir: string): this {
    this.skillsDir = dir;
    return this;
  }

  /**
   * Import a skill from a specific SKILL.md file or skill directory.
   * The skill is loaded at build() time and registered with source='custom'.
   * Can be called multiple times to import multiple skills.
   */
  withSkillFile(filePath: string): this {
    this.skillFiles.push(filePath);
    return this;
  }

  withPluginsDirectory(dir: string): this {
    this.pluginsDir = dir;
    return this;
  }

  withMemoryStore(store: AgentConfig["memoryStore"]): this {
    this.memoryStore = store;
    return this;
  }

  /** Project scope is always implied by the working directory so every run is project-aware. */
  private resolveMemoryScopes(): MemoryScopeRef[] {
    return memoryScopesForRun({ projectRoot: this.workingDirectory, extra: this.memoryScopes });
  }

  /** Add a memory scope this run may read. The project scope is always implied by the working directory. */
  withMemoryScope(scope: MemoryScopeRef): this {
    this.memoryScopes = [...this.memoryScopes.filter(
      (existing) => existing.scope !== scope.scope || existing.scopeId !== scope.scopeId,
    ), scope];
    return this;
  }

  withContextLoader(loader: IContextLoader): this {
    this.contextLoader = loader;
    return this;
  }

  withSessionStore(store: NonNullable<AgentConfig["sessionStore"]>): this {
    this.sessionStore = store;
    return this;
  }

  withRemoteToolStore(store: RemoteToolStore, projectId = process.env.AGENT_PROJECT_ID ?? "default"): this {
    this.remoteToolStore = store;
    this.projectId = projectId;
    return this;
  }

  withTool(tool: ITool): this {
    this.customTools = [...this.customTools.filter((existing) => existing.name !== tool.name), tool];
    this.toolRegistry.register(tool);
    return this;
  }

  private createToolRegistry(remoteToolStore: RemoteToolStore | undefined, projectId: string): ToolRegistry {
    const registry = new ToolRegistry();
    // A resumable checkpoint cannot reattach to a process-owned Bash job.
    const canBackground = !this.runCheckpointStore &&
      (!this.toolExecutionPolicy || this.toolExecutionPolicy.commands.mode === "unrestricted");
    registerBuiltinTools(registry, this.toolOutputs, new BashTool(canBackground));
    if (this.sessionStore) registry.register(new SessionHistoryTool(this.sessionStore));
    for (const tool of this.customTools) registry.register(tool);
    if (remoteToolStore) {
      registry.register(new RemoteProjectActionTool({ store: remoteToolStore, projectId }));
    }
    return registry;
  }

  private systemPromptWithRemoteTools(remoteToolStore: RemoteToolStore | undefined, projectId: string): string | undefined {
    const tools = remoteToolStore?.listEnabledTools(projectId) ?? [];
    if (tools.length === 0) return this.systemPrompt;
    const summary = ["可用远程项目工具：", ...tools.map(describeRemoteTool)].join("\n");
    return [this.systemPrompt, summary].filter(Boolean).join("\n\n");
  }

  /**
   * Set the AutoCompact threshold as a fraction of maxTokens (default 0.6).
   * When estimated token usage exceeds this fraction, history is summarized.
   */
  withCompactThreshold(fraction: number): this {
    this.compactThreshold = fraction;
    return this;
  }

  /**
   * Restrict which built-in tools are available. Pass an empty array to re-enable all tools.
   * Takes effect on the next buildSync() call.
   */
  withEnabledTools(toolNames: string[]): this {
    this.enabledTools = toolNames.length > 0 ? toolNames : null;
    this.allowUnlistedDynamicTools = true;
    return this;
  }

  /** Apply an exact per-run allowlist. null means all; [] means none. */
  withExactEnabledTools(toolNames: string[] | null): this {
    this.enabledTools = toolNames === null
      ? null
      : [...new Set(toolNames.map((name) => name.trim()).filter(Boolean))];
    this.allowUnlistedDynamicTools = false;
    return this;
  }

  /**
   * Restrict which skills are available. Pass an empty array to re-enable all skills.
   * Takes effect on the next build()/buildSync() call.
   */
  withEnabledSkills(skillNames: string[]): this {
    this.enabledSkills = skillNames.length > 0 ? skillNames : null;
    return this;
  }

  /** Apply an exact per-run allowlist. null means all; [] means none. */
  withExactEnabledSkills(skillNames: string[] | null): this {
    this.enabledSkills = skillNames === null
      ? null
      : [...new Set(skillNames.map((name) => name.trim()).filter(Boolean))];
    return this;
  }

  withActivatedSkills(skillNames: string[]): this {
    this.activatedSkills = [...new Set(skillNames.map((name) => name.trim()).filter(Boolean))];
    return this;
  }

  withSemanticSkillMatching(enabled: boolean): this {
    this.semanticSkillMatching = enabled;
    return this;
  }

  /** Disable the broad skill search tool while keeping exact-name skill_load. */
  withSkillDiscovery(enabled: boolean): this {
    this.skillDiscoveryEnabled = enabled;
    return this;
  }

  withReasoningEffort(effort: import("@agent/core").ReasoningEffort): this {
    this.reasoningEffort = effort;
    return this;
  }

  withToolPermissionGate(gate: Pick<ToolPermissionGate, "authorize">): this {
    this.toolPermissionGate = gate;
    return this;
  }

  withToolExecutionPolicy(policy: ToolExecutionPolicy | undefined): this {
    this.toolExecutionPolicy = policy;
    return this;
  }

  /**
   * Register a decorator applied to the fully composed tool executor
   * (after the permission gate, e.g. for checkpointing or auditing).
   * Multiple decorators compose in registration order.
   */
  withToolExecutorDecorator(decorator: (executor: IToolExecutor) => IToolExecutor): this {
    this.toolExecutorDecorator = this.toolExecutorDecorator
      ? (executor) => decorator(this.toolExecutorDecorator!(executor))
      : decorator;
    return this;
  }

  async build(): Promise<IAgentLoop> {
    if (!this.modelProvider) {
      throw new Error("Model provider is required. Call withModelProvider() or withModel()");
    }

    const remoteToolStore = this.remoteToolStore;
    const projectId = this.projectId;

    // Wire model provider into skill registry for semantic matching
    this.skillRegistry.setModelProvider(this.modelProvider);
    this.skillRegistry.setSemanticMatchingEnabled(this.semanticSkillMatching);

    // Initialize memory store (use injected or fall back to filesystem)
    const memoryStore = this.memoryStore ?? new FileSystemMemoryStore(this.workingDirectory);

    const toolRegistry = this.createToolRegistry(remoteToolStore, projectId);
    this.toolRegistry = toolRegistry;

    // Load skills from all discovered sources, then optionally add from explicit dir
    const discoveredSkills = await this.skillLoader.loadAll(this.workingDirectory);
    for (const skill of discoveredSkills) {
      this.skillRegistry.register(skill);
    }
    if (this.skillsDir) {
      const extraSkills = await this.skillLoader.loadFromDirectory(this.skillsDir, "custom");
      for (const skill of extraSkills) {
        if (!this.skillRegistry.get(skill.name)) {
          this.skillRegistry.register(skill);
        }
      }
    }

    // Import individual skill files specified via withSkillFile()
    for (const filePath of this.skillFiles) {
      const skill = await this.skillLoader.loadFromFile(filePath);
      if (!this.skillRegistry.get(skill.name)) {
        this.skillRegistry.register({ ...skill, source: "custom" });
      }
    }
    if (this.skillDiscoveryEnabled) {
      toolRegistry.register(new SkillDiscoverTool(this.skillRegistry, this.enabledSkills));
    }
    toolRegistry.register(new SkillLoadTool(this.skillRegistry, this.enabledSkills));

    const contextAssembler = new ContextAssembler(this.contextLoader, hostOperatingSystem);

    const config: AgentConfig = {
      diagnosticObserver: this.diagnosticObserver,
      runCheckpointStore: this.runCheckpointStore,
      modelProvider: this.modelProvider,
      toolRegistry,
      toolExecutor: this.composeToolExecutor(toolRegistry),
      contextAssembler,
      skillRegistry: this.skillRegistry,
      memoryStore,
      memoryScopes: this.resolveMemoryScopes(),
      sessionStore: this.sessionStore,
      workingDirectory: this.workingDirectory,
      maxTokens: this.maxTokens,
      maxOutputTokens: this.maxOutputTokens,
      systemPrompt: this.systemPromptWithRemoteTools(remoteToolStore, projectId),
      compactThreshold: this.compactThreshold,
      enabledTools: this.enabledTools,
      allowUnlistedDynamicTools: this.allowUnlistedDynamicTools,
      enabledSkills: this.enabledSkills,
      activatedSkills: [...this.activatedSkills],
      reasoningEffort: this.reasoningEffort,
      finishTurn: this.finishTurn,
    };

    return this.createAgent(config);
  }

  /** Synchronous build — loads skills from disk */
  buildSync(): IAgentLoop {
    if (!this.modelProvider) {
      throw new Error("Model provider is required. Call withModelProvider() or withModel()");
    }

    const remoteToolStore = this.remoteToolStore;
    const projectId = this.projectId;

    // Wire model provider into skill registry for semantic matching
    this.skillRegistry.setModelProvider(this.modelProvider);
    this.skillRegistry.setSemanticMatchingEnabled(this.semanticSkillMatching);

    const memoryStore = this.memoryStore ?? new FileSystemMemoryStore(this.workingDirectory);
    const toolRegistry = this.createToolRegistry(remoteToolStore, projectId);
    this.toolRegistry = toolRegistry;

    // Load skills from disk
    const discoveredSkills = this.skillLoader.loadAllSync(this.workingDirectory);
    for (const skill of discoveredSkills) {
      this.skillRegistry.register(skill);
    }
    if (this.skillsDir) {
      const extraSkills = this.skillLoader.loadFromDirectorySync(this.skillsDir, "custom");
      for (const skill of extraSkills) {
        if (!this.skillRegistry.get(skill.name)) {
          this.skillRegistry.register(skill);
        }
      }
    }
    for (const filePath of this.skillFiles) {
      const skill = this.skillLoader.loadFromFileSync(filePath);
      if (!this.skillRegistry.get(skill.name)) {
        this.skillRegistry.register({ ...skill, source: "custom" });
      }
    }
    if (this.skillDiscoveryEnabled) {
      toolRegistry.register(new SkillDiscoverTool(this.skillRegistry, this.enabledSkills));
    }
    toolRegistry.register(new SkillLoadTool(this.skillRegistry, this.enabledSkills));

    const contextAssembler = new ContextAssembler(this.contextLoader, hostOperatingSystem);

    const config: AgentConfig = {
      diagnosticObserver: this.diagnosticObserver,
      runCheckpointStore: this.runCheckpointStore,
      modelProvider: this.modelProvider,
      toolRegistry,
      toolExecutor: this.composeToolExecutor(toolRegistry),
      contextAssembler,
      skillRegistry: this.skillRegistry,
      memoryStore,
      memoryScopes: this.resolveMemoryScopes(),
      sessionStore: this.sessionStore,
      workingDirectory: this.workingDirectory,
      maxTokens: this.maxTokens,
      maxOutputTokens: this.maxOutputTokens,
      systemPrompt: this.systemPromptWithRemoteTools(remoteToolStore, projectId),
      compactThreshold: this.compactThreshold,
      enabledTools: this.enabledTools,
      allowUnlistedDynamicTools: this.allowUnlistedDynamicTools,
      enabledSkills: this.enabledSkills,
      activatedSkills: [...this.activatedSkills],
      reasoningEffort: this.reasoningEffort,
      finishTurn: this.finishTurn,
    };

    return this.createAgent(config);
  }

  private createAgent(config: AgentConfig): IAgentLoop {
    const bash = config.toolRegistry.get("bash");
    return new AgentFactory(
      this.toolOutputs, this.toolExecutionPolicy?.allowedTools, bash instanceof BashTool ? bash : undefined,
    ).create(config);
  }

  private decorateExecutor(executor: IToolExecutor): IToolExecutor {
    return this.toolExecutorDecorator ? this.toolExecutorDecorator(executor) : executor;
  }

  private composeToolExecutor(registry: ToolRegistry): IToolExecutor {
    const gate = this.toolPermissionGate;
    const bash = registry.get("bash");
    const approved = gate
      ? new PermissionAwareToolExecutor(registry, {
        authorize: (name, args, ctx) => {
          if (name === "bash" && bash instanceof BashTool && registry.get(name) === bash && bash.isJobControl(args)) {
            // These actions only inspect or stop an existing job owned by this run.
            return Promise.resolve(ctx.signal?.aborted ? "cancel" : "allow");
          }
          return gate.authorize(name, args, ctx);
        },
      })
      : registry;
    const decorated = this.decorateExecutor(approved);
    return this.toolExecutionPolicy
      ? new PolicyAwareToolExecutor(decorated, this.toolExecutionPolicy, gate)
      : decorated;
  }

  getToolRegistry(): ToolRegistry {
    return this.toolRegistry;
  }

  getSkillRegistry(): SkillRegistry {
    return this.skillRegistry;
  }

  getModelRegistry(): ModelRegistry {
    return this.modelRegistry;
  }
}
