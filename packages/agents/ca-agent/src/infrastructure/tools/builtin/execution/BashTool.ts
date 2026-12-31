import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { ITool, ToolContext, ToolResult } from "@agent/core";
import { BashJob } from "../../bash-job.js";

const DEFAULT_YIELD_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_JOBS_PER_RUN = 16;
const milliseconds = z.number().int().min(0).max(2_147_483_647);
const jobControl = z.object({
  action: z.enum(["status", "cancel"]),
  job_id: z.string().uuid(),
}).strict();
const properties = {
  command: { type: "string", description: "Shell command to execute." },
  timeout: { type: "integer", description: "Total execution timeout in milliseconds (default 120000, 0 disables it)." },
  background: { type: "boolean", description: "True returns a job ID immediately. False waits for the command to exit. Omit to let long commands continue in the background." },
  yield_time_ms: { type: "integer", description: "Milliseconds to wait before returning a job ID (default 5000). Applies when background is omitted." },
  action: { type: "string", enum: ["status", "cancel"], description: "Inspect or cancel a job from this run. Supply job_id and omit command." },
  job_id: { type: "string", description: "Background job ID returned by bash." },
  replace_job_id: { type: "string", description: "Cancel this job and wait for it to stop before executing command. Use when a new user instruction makes a pending command obsolete." },
};

export class BashTool implements ITool {
  readonly name = "bash";
  get description() {
    const base = "Execute a shell command in the working directory. Use grep or glob for file searches.";
    return this.canBackground ? [
      base,
      "A running result includes a job ID. Treat it as unfinished. To wait for completion, return without calling another tool; the runtime waits and provides the result when the command exits.",
      "Use status for a quick check or cancel to stop a job. Continue other independent work when needed. Do not poll in a loop or start another copy of a running command.",
      "If a new user instruction replaces a pending command, use replace_job_id on the new command or cancel the old job before doing other work.",
    ].join(" ") : base;
  }
  readonly schema = z.object({
    command: z.string().min(1),
    timeout: milliseconds.default(DEFAULT_TIMEOUT_MS),
    background: z.boolean().optional(),
    yield_time_ms: milliseconds.default(DEFAULT_YIELD_MS),
    replace_job_id: z.string().uuid().optional(),
    action: z.never().optional(),
    job_id: z.never().optional(),
  }).or(jobControl);
  get parameters() {
    return {
      type: "object",
      properties: this.canBackground ? properties : { command: properties.command, timeout: properties.timeout },
      ...(this.canBackground ? {} : { required: ["command"] }),
      additionalProperties: false,
    };
  }
  private readonly jobs = new Map<string, BashJob>();

  constructor(private readonly canBackground = true) {}

  isJobControl(args: Record<string, unknown>): boolean {
    return jobControl.safeParse(args).success;
  }

  async execute(params: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const parsed = this.schema.safeParse(params);
    if (!parsed.success) return this.error(`Invalid parameters: ${parsed.error.message}`);
    const input = parsed.data;
    if (ctx.signal?.aborted) return this.error("Command cancelled");
    if (!this.canBackground && (input.action || input.background === true || input.replace_job_id)) {
      return this.error("Background commands are unavailable in checkpointed runs");
    }
    try {
      if (input.action) {
        const job = this.findJob(input.job_id, ctx);
        if (input.action === "cancel") await job.cancel();
        job.reported = Boolean(job.outcome);
        return this.describe(job);
      }

      if (input.replace_job_id) {
        const job = this.findJob(input.replace_job_id, ctx);
        await job.cancel();
        if (job.outcome?.status !== "cancelled") {
          return this.error(`Bash job ${job.id} already ended (${job.outcome?.status}). Check its result before deciding whether to run the replacement.`);
        }
        job.reported = true;
      }
      if (ctx.signal?.aborted) return this.error("Command cancelled");
      const jobs = this.forRun(ctx.sessionId, ctx.signal);
      if (jobs.length >= MAX_JOBS_PER_RUN) {
        const reported = jobs.find(job => job.reported && job.outcome);
        if (!reported) return this.error("Too many background commands in this run");
        this.jobs.delete(reported.id);
      }
      const job = new BashJob(input.command, ctx.workingDirectory, input.timeout, ctx.sessionId, ctx.signal);
      this.jobs.set(job.id, job);
      if (!this.canBackground || input.background === false) await job.finished;
      else if (input.background !== true && input.yield_time_ms > 0) {
        const timer = new AbortController();
        try {
          await Promise.race([job.finished, delay(input.yield_time_ms, undefined, { signal: timer.signal })]);
        } finally {
          timer.abort();
        }
      }
      if (job.outcome) {
        this.jobs.delete(job.id);
        return {
          toolCallId: "", content: job.outcome.output,
          ...(job.outcome.status !== "completed" && { isError: true }),
        };
      }
      job.background = true;
      return this.describe(job);
    } catch (error) {
      return this.error(error instanceof Error ? error.message : String(error));
    }
  }

  hasBackgroundWork(sessionId: string, signal: AbortSignal): boolean {
    return this.forRun(sessionId, signal).some(job => job.background && (!job.outcome || !job.reported));
  }

  hasNewResults(sessionId: string, signal: AbortSignal): boolean {
    return this.forRun(sessionId, signal).some(job => job.background && job.outcome && !job.reported);
  }

  takeResults(sessionId: string, signal: AbortSignal): ToolResult[] {
    return this.forRun(sessionId, signal).filter(job => job.background && job.outcome && !job.reported).map(job => {
      job.reported = true;
      return this.describe(job);
    });
  }

  async closeRun(sessionId: string, signal: AbortSignal): Promise<void> {
    const jobs = this.forRun(sessionId, signal);
    await Promise.allSettled(jobs.map(job => job.cancel()));
    for (const job of jobs) this.jobs.delete(job.id);
  }

  private forRun(sessionId: string, signal?: AbortSignal): BashJob[] {
    return [...this.jobs.values()].filter(job => job.sessionId === sessionId && job.signal === signal);
  }

  private findJob(id: string, ctx: ToolContext): BashJob {
    const job = this.jobs.get(id);
    if (!job?.background || job.sessionId !== ctx.sessionId || job.signal !== ctx.signal) {
      throw new Error("Background command is not available in this run");
    }
    return job;
  }

  private describe(job: BashJob): ToolResult {
    const status = job.outcome?.status ?? "running";
    const output = job.outcome ? `\n${job.outcome.output}` : "";
    return {
      toolCallId: job.id,
      content: `Bash job ${job.id}: ${status}${output}`,
      metadata: { jobId: job.id, status },
      ...((status === "failed" || status === "timed_out") && { isError: true }),
    };
  }

  private error(content: string): ToolResult {
    return { toolCallId: "", content, isError: true };
  }
}
