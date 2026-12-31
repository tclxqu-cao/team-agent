import {
  classifyToolPermission,
  normalizeToolPermissionMode,
  type IToolExecutor,
  type ToolApprovalDecision,
  type ToolContext,
  type ToolPermissionClassification,
  type ToolPermissionMode,
  type ToolPermissionRequest,
  type ToolResult,
} from "@agent/core";

export interface ToolPermissionGateOptions {
  /** A Bot can require confirmation even when the target is its own working directory. */
  requireWorkspaceWriteApproval?: boolean;
  resolveMode(sessionId: string): ToolPermissionMode | Promise<ToolPermissionMode>;
  requestApproval(request: ToolPermissionRequest): Promise<ToolApprovalDecision>;
}

function requiresApproval(mode: ToolPermissionMode, classification: ToolPermissionClassification): boolean {
  if (mode === "full-access") return false;
  if (mode === "auto-approval") return classification.risky || classification.kind === "unknown";
  return ["external-write", "shell", "network", "remote", "risky-local", "unknown"].includes(classification.kind);
}

export class ToolPermissionGate {
  private readonly sessionApprovals = new Map<string, Set<string>>();
  private readonly approvalQueues = new Map<string, Promise<void>>();

  constructor(private readonly options: ToolPermissionGateOptions) {}

  clearSession(sessionId: string): void {
    this.sessionApprovals.delete(sessionId);
  }

  async authorize(
    toolName: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<"allow" | "deny" | "cancel"> {
    if (ctx.signal?.aborted) return "cancel";
    const mode = normalizeToolPermissionMode(await this.options.resolveMode(ctx.sessionId));
    if (mode === "full-access") return "allow";

    const classification = classifyToolPermission(toolName, args, ctx.workingDirectory);
    if (!requiresApproval(mode, classification)
      && !(this.options.requireWorkspaceWriteApproval && classification.kind === "workspace-write")) return "allow";
    if (this.sessionApprovals.get(ctx.sessionId)?.has(classification.resourceKey)) return "allow";

    return this.enqueue(ctx.sessionId, async () => {
      if (ctx.signal?.aborted) return "cancel";
      if (this.sessionApprovals.get(ctx.sessionId)?.has(classification.resourceKey)) return "allow";
      const decision = await this.options.requestApproval({
        sessionId: ctx.sessionId,
        toolName,
        summary: classification.summary,
        reason: classification.reason,
        resourceKey: classification.resourceKey,
        args,
      });
      if (ctx.signal?.aborted) return "cancel";
      if (decision === "allow-session") {
        const approvals = this.sessionApprovals.get(ctx.sessionId) ?? new Set<string>();
        approvals.add(classification.resourceKey);
        this.sessionApprovals.set(ctx.sessionId, approvals);
        return "allow";
      }
      if (decision === "allow-once") return "allow";
      return decision;
    });
  }

  private async enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.approvalQueues.get(sessionId) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => current);
    this.approvalQueues.set(sessionId, queued);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.approvalQueues.get(sessionId) === queued) this.approvalQueues.delete(sessionId);
    }
  }
}

export class PermissionAwareToolExecutor implements IToolExecutor {
  constructor(
    private readonly delegate: IToolExecutor,
    private readonly gate: Pick<ToolPermissionGate, "authorize">,
  ) {}

  validate(name: string, args: Record<string, unknown>): boolean {
    return this.delegate.validate(name, args);
  }

  getAuthorizationPolicy(name: string) {
    return this.delegate.getAuthorizationPolicy?.(name) ?? "default";
  }

  getNetworkAccess(name: string) {
    return this.delegate.getNetworkAccess?.(name) ?? "none";
  }

  async execute(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    if (this.getAuthorizationPolicy(name) === "direct") {
      return this.delegate.execute(name, args, ctx);
    }
    const decision = await this.gate.authorize(name, args, ctx);
    if (decision === "cancel") throw new Error("turn_aborted");
    if (decision === "deny") {
      return {
        toolCallId: "",
        content: `Permission denied by user: ${name}`,
        isError: true,
      };
    }
    return this.delegate.execute(name, args, ctx);
  }
}
