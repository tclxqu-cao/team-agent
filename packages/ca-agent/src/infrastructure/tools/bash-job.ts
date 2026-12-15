import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const STOP_TIMEOUT_MS = 5_000;

type JobStatus = "completed" | "failed" | "cancelled" | "timed_out";
type JobOutcome = { status: JobStatus; output: string };

export class BashJob {
  readonly id = randomUUID();
  readonly finished: Promise<JobOutcome>;
  outcome?: JobOutcome;
  background = false;
  reported = false;
  private stopReason?: { status: JobStatus; message: string };
  private stopping?: Promise<void>;
  private readonly child: ChildProcess;

  constructor(
    command: string,
    cwd: string,
    timeout: number,
    readonly sessionId: string,
    readonly signal?: AbortSignal,
  ) {
    const child = this.child = spawn(command, {
      cwd, shell: true, detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.finished = new Promise((resolve) => {
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const append = (chunks: Buffer[], size: number, chunk: Buffer) => {
        const accepted = Math.min(chunk.length, MAX_OUTPUT_BYTES - size);
        if (accepted) chunks.push(chunk.subarray(0, accepted));
        if (accepted < chunk.length) {
          void this.stop("failed", "Command exceeded its output limit").catch(() => {});
        }
        return size + accepted;
      };
      child.stdout?.on("data", (chunk: Buffer) => { stdoutBytes = append(stdout, stdoutBytes, chunk); });
      child.stderr?.on("data", (chunk: Buffer) => { stderrBytes = append(stderr, stderrBytes, chunk); });
      const abort = () => { void this.cancel().catch(() => {}); };
      const timer = timeout > 0 ? setTimeout(() => {
        void this.stop("timed_out", `Command timed out after ${timeout} ms`).catch(() => {});
      }, timeout) : undefined;
      timer?.unref();
      signal?.addEventListener("abort", abort, { once: true });

      const finish = (failure?: { status: JobStatus; message: string }) => {
        if (this.outcome) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        const output = Buffer.concat(stdout).toString("utf8");
        const errors = Buffer.concat(stderr).toString("utf8");
        this.outcome = failure ? {
          status: failure.status,
          output: [failure.message, output && `stdout:\n${output}`, errors && `stderr:\n${errors}`].filter(Boolean).join("\n"),
        } : { status: "completed", output: output || "(no output)" };
        resolve(this.outcome);
      };

      child.once("error", (error) => {
        if (!child.pid) finish(this.stopReason ?? { status: "failed", message: error.message });
      });
      child.once("close", (code, exitSignal) => {
        finish(this.stopReason ?? (code === 0 ? undefined : {
          status: "failed",
          message: exitSignal ? `Command terminated by ${exitSignal}` : `Command exited with status ${code}`,
        }));
      });
    });
    if (signal?.aborted) void this.cancel().catch(() => {});
  }

  cancel() {
    return this.stop("cancelled", "Command cancelled");
  }

  private stop(status: JobStatus, message: string): Promise<void> {
    if (this.outcome) return Promise.resolve();
    if (this.stopping) return this.stopping;
    const reason = this.stopReason = { status, message };
    this.stopping = (async () => {
      const pid = this.child.pid;
      if (pid && process.platform === "win32") {
        await new Promise<void>((resolve, reject) => {
          execFile("taskkill", ["/PID", String(pid), "/T", "/F"], {
            windowsHide: true, timeout: STOP_TIMEOUT_MS,
          }, error => {
            if (error && this.child.exitCode === null && this.child.signalCode === null) reject(error);
            else resolve();
          });
        });
      } else if (pid) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      const timer = new AbortController();
      try {
        await Promise.race([this.finished, delay(STOP_TIMEOUT_MS, undefined, { signal: timer.signal }).then(() => {
          throw new Error(`Could not confirm that Bash job ${this.id} stopped`);
        })]);
      } finally {
        timer.abort();
      }
    })().catch(error => {
      if (this.stopReason === reason) this.stopReason = undefined;
      throw error;
    }).finally(() => { this.stopping = undefined; });
    return this.stopping;
  }
}
