import { z } from "zod";
import type {
  MemoryAccess,
  ITool,
  MemoryEntry,
  MemoryQueryOptions,
  MemoryScope,
  MemoryScopeRef,
  MemoryType,
  ToolContext,
  ToolResult,
} from "@agent/core";
import { memoryScopesForRun } from "../../../../domain/memory/scopes.js";

/** Registered by the gateway for every CA run when memory is enabled. */
const MEMORY_TYPES = ["user", "feedback", "project", "reference"] as const;
const SAVABLE_SCOPES = ["project", "global", "agent", "session"] as const;
const MEMORY_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_CONTENT_CHARS = 8000;

export interface MemoryToolOptions {
  /** Agent definition id. Required for the `agent` scope. */
  agentId?: string;
  defaultScope?: MemoryScope;
  /** Project root. Defaults to the run's working directory. */
  projectId?: string;
  /** An adapter may supply the scopes already authorized for this run. */
  scopes?: MemoryScopeRef[];
}

/** Project memories key off the working directory so each project keeps its own set. */
function projectScope(ctx: ToolContext, options: MemoryToolOptions): MemoryScopeRef {
  return memoryScopesForRun({
    projectRoot: options.projectId ?? ctx.workingDirectory,
    sessionId: ctx.sessionId,
    agentId: options.agentId,
  }).find((ref) => ref.scope === "project")!;
}

/** Widening read order: this session → this agent → this project → global. */
function readScopes(ctx: ToolContext, options: MemoryToolOptions): MemoryScopeRef[] {
  return options.scopes ?? memoryScopesForRun({
    projectRoot: options.projectId ?? ctx.workingDirectory,
    sessionId: ctx.sessionId,
    agentId: options.agentId,
  });
}

function resolveWriteScope(
  requested: MemoryScope | undefined,
  ctx: ToolContext,
  options: MemoryToolOptions,
): MemoryScopeRef {
  switch (requested ?? options.defaultScope ?? "project") {
    case "global":
      return { scope: "global", scopeId: "" };
    case "session":
      return { scope: "session", scopeId: ctx.sessionId };
    case "agent":
      return options.agentId
        ? { scope: "agent", scopeId: options.agentId }
        : projectScope(ctx, options);
    case "project":
    default:
      return projectScope(ctx, options);
  }
}

function describeEntry(entry: MemoryEntry): string {
  return `[${entry.scope}] ${entry.name}: ${entry.description}`;
}

function readOptions(scopes: readonly MemoryScopeRef[], type?: MemoryType, limit?: number): MemoryQueryOptions {
  return {
    scopes,
    ...(type ? { types: [type] } : {}),
    ...(limit ? { limit } : {}),
  };
}

export class MemorySearchTool implements ITool {
  readonly name = "memory_search";
  readonly description =
    "Search long-term memory for user preferences, project conventions and facts recorded in earlier sessions. " +
    "Call this before asking the user to repeat something, and whenever an earlier decision or project rule may apply. " +
    "Results are scoped to the current session, agent, project and global preferences.";
  readonly networkAccess = "none" as const;
  readonly schema = z.object({
    query: z.string().min(1).describe("Keywords describing what you need to recall"),
    type: z.enum(MEMORY_TYPES).optional().describe("Restrict results to one memory type"),
    limit: z.number().int().min(1).max(20).optional().describe("Maximum results (default 8)"),
  });
  readonly parameters = {
    type: "object",
    properties: {
      query: { type: "string", description: "Keywords describing what you need to recall" },
      type: { type: "string", enum: [...MEMORY_TYPES], description: "Restrict results to one memory type" },
      limit: { type: "number", description: "Maximum results (default 8)" },
    },
    required: ["query"],
  };

  constructor(
    private readonly store: MemoryAccess,
    private readonly options: MemoryToolOptions = {},
  ) {}

  async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const parsed = this.schema.safeParse(params);
    if (!parsed.success) {
      return { toolCallId: "", content: `Invalid params: ${parsed.error.message}`, isError: true };
    }

    const limit = parsed.data.limit ?? 8;
    const results = await this.store.search(
      parsed.data.query,
      readOptions(readScopes(ctx, this.options), parsed.data.type, limit),
    );
    if (results.length === 0) {
      return { toolCallId: "", content: "No matching memories." };
    }

    const body = results
      .map((result, index) => {
        const snippet = result.snippet ? `\n   ${result.snippet}` : "";
        return `${index + 1}. ${describeEntry(result.entry)}${snippet}`;
      })
      .join("\n");
    return { toolCallId: "", content: body, metadata: { count: results.length } };
  }
}

export class MemorySaveTool implements ITool {
  readonly name = "memory_save";
  static readonly description =
    "Save a durable memory so later sessions can reuse it. Save user preferences, project conventions, " +
    "non-obvious decisions and recurring pitfalls. Do not save secrets, credentials, one-off task state, " +
    "or anything already in the repository. Reusing the same name updates the existing memory.";
  readonly description = MemorySaveTool.description;
  readonly networkAccess = "none" as const;
  readonly schema = z.object({
    name: z.string().regex(MEMORY_NAME).describe("Stable kebab-case identifier, e.g. build-and-test"),
    description: z.string().min(1).max(200).describe("One line explaining when this memory applies"),
    type: z.enum(MEMORY_TYPES).describe("user preference / feedback / project fact / reference"),
    content: z.string().min(1).max(MAX_CONTENT_CHARS).describe("The memory itself, in Markdown"),
    scope: z.enum(SAVABLE_SCOPES).optional().describe("Defaults to project"),
    tags: z.array(z.string()).max(8).optional().describe("Optional keywords for later recall"),
  });
  static readonly parameters = {
    type: "object",
    properties: {
      name: { type: "string", description: "Stable kebab-case identifier, e.g. build-and-test" },
      description: { type: "string", description: "One line explaining when this memory applies" },
      type: { type: "string", enum: [...MEMORY_TYPES], description: "user / feedback / project / reference" },
      content: { type: "string", description: "The memory itself, in Markdown" },
      scope: { type: "string", enum: [...SAVABLE_SCOPES], description: "Defaults to project" },
      tags: { type: "array", items: { type: "string" }, description: "Optional keywords for later recall" },
    },
    required: ["name", "description", "type", "content"],
  };

  readonly parameters = MemorySaveTool.parameters;

  constructor(
    private readonly store: MemoryAccess,
    private readonly options: MemoryToolOptions = {},
  ) {}

  async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const parsed = this.schema.safeParse(params);
    if (!parsed.success) {
      return { toolCallId: "", content: `Invalid params: ${parsed.error.message}`, isError: true };
    }
    if ((parsed.data.scope ?? this.options.defaultScope) === "agent" && !this.options.agentId) {
      return {
        toolCallId: "",
        content: "The agent scope is unavailable for this run; use project or global.",
        isError: true,
      };
    }

    const target = resolveWriteScope(parsed.data.scope, ctx, this.options);
    if (this.options.scopes && !this.options.scopes.some(scope => scope.scope === target.scope && scope.scopeId === target.scopeId)) {
      return { toolCallId: "", content: "The requested memory scope is unavailable for this run.", isError: true };
    }
    const existing = await this.store.get(parsed.data.name, { scopes: [target] });
    const now = new Date().toISOString();

    await this.store.set({
      name: parsed.data.name,
      description: parsed.data.description,
      type: parsed.data.type,
      content: parsed.data.content,
      scope: target.scope,
      scopeId: target.scopeId,
      tags: parsed.data.tags ?? [],
      created: existing?.created ?? now,
      updated: now,
    });

    return {
      toolCallId: "",
      content: `${existing ? "Updated" : "Saved"} memory "${parsed.data.name}" in the ${target.scope} scope.`,
      metadata: { name: parsed.data.name, scope: target.scope },
    };
  }
}

export class MemoryForgetTool implements ITool {
  readonly name = "memory_forget";
  static readonly description =
    "Delete a memory that is wrong, obsolete, or that the user asked you to forget. " +
    "Searches the current session, agent and project scopes, then global, and removes the first match.";
  readonly description = MemoryForgetTool.description;
  readonly networkAccess = "none" as const;
  readonly schema = z.object({
    name: z.string().min(1).describe("Exact memory name to delete"),
  });
  static readonly parameters = {
    type: "object",
    properties: {
      name: { type: "string", description: "Exact memory name to delete" },
    },
    required: ["name"],
  };

  readonly parameters = MemoryForgetTool.parameters;

  constructor(
    private readonly store: MemoryAccess,
    private readonly options: MemoryToolOptions = {},
  ) {}

  async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const parsed = this.schema.safeParse(params);
    if (!parsed.success) {
      return { toolCallId: "", content: `Invalid params: ${parsed.error.message}`, isError: true };
    }

    const scopes = readScopes(ctx, this.options);
    for (const scope of scopes) {
      const existing = await this.store.get(parsed.data.name, { scopes: [scope] });
      if (!existing) continue;
      await this.store.delete(parsed.data.name, { scopes: [scope] });
      return {
        toolCallId: "",
        content: `Deleted memory "${parsed.data.name}" from the ${scope.scope} scope.`,
        metadata: { name: parsed.data.name, scope: scope.scope },
      };
    }

    return { toolCallId: "", content: `No memory named "${parsed.data.name}" was found.`, isError: true };
  }
}
