import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { extractThenDelete, type ExtractionMessage, type ExtractionReceipt, type MemoryScopeRef, type TemporaryExtractionEngine } from "@agent/memory";
import { OpenVikingTemporaryExtraction, scopedOpenVikingHttp } from "./openviking.js";
export { selectedMemoryDecision } from "@agent/memory";

export interface ExtractionJobSource {
  sessionId: string;
  runId: string;
  start?: number;
  end?: number;
}

interface Job {
  source: ExtractionJobSource;
  scope: MemoryScopeRef;
  receipt: ExtractionReceipt;
  attempts: number;
  retryAt: number;
}

export class ExtractionQueue {
  private active?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(
    private readonly directory: string,
    private readonly sourceMessages: (source: ExtractionJobSource) => Promise<ExtractionMessage[] | null>,
    private readonly engineForScope: (scope: MemoryScopeRef) => TemporaryExtractionEngine,
    private readonly warn: () => void = () => {},
  ) {}

  async enqueue(source: ExtractionJobSource, scope: MemoryScopeRef): Promise<void> {
    const id = createHash("sha256").update(JSON.stringify([source.sessionId, source.runId])).digest("hex");
    const path = join(this.directory, id + ".json");
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const job: Job = { source, scope, receipt: { sessionId: "ar-" + id.slice(0, 40), stage: "created" }, attempts: 0, retryAt: 0 };
    try {
      // The only writer for this spool is this owning gateway or broker.
      await writeFile(path, JSON.stringify(job), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    this.wake();
  }

  start() {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => this.wake(), 15_000);
    this.timer.unref();
    this.wake();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  private wake() {
    if (!this.active && !this.stopped) {
      this.active = this.work().catch(this.warn).finally(() => { this.active = undefined; });
    }
  }

  private async persist(path: string, job: Job) {
    const pending = path + "." + randomUUID() + ".tmp";
    await writeFile(pending, JSON.stringify(job), { mode: 0o600 });
    await rename(pending, path);
  }

  private async work() {
    const files = await readdir(this.directory).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    for (const file of files) {
      if (this.stopped) return;
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      const path = join(this.directory, file);
      let job: Job;
      try { job = JSON.parse(await readFile(path, "utf8")); }
      catch { this.warn(); continue; }
      if (job.receipt.stage === "complete" || job.retryAt > Date.now()) continue;
      try {
        const needsHistory = ["created", "submitting", "submitted", "committing"].includes(job.receipt.stage);
        const messages = needsHistory ? await this.sourceMessages(job.source) : [];
        if (!messages) throw new Error("Extraction source is not available");
        if (job.receipt.stage === "created" && !messages.some(message => message.role === "assistant" && message.content.trim())) {
          job.receipt.stage = "complete";
          await this.persist(path, job);
          continue;
        }
        await extractThenDelete(this.engineForScope(job.scope), job.receipt, messages, async receipt => {
          job.receipt = receipt;
          await this.persist(path, job);
        });
      } catch {
        job.attempts++;
        job.retryAt = Date.now() + Math.min(600_000, 5_000 * 2 ** Math.min(job.attempts, 7));
        await this.persist(path, job);
        this.warn();
      }
    }
  }
}

export function openVikingExtractionQueue(
  directory: string,
  readMessages: (source: ExtractionJobSource) => Promise<ExtractionMessage[] | null>,
  warn: () => void,
  env: NodeJS.ProcessEnv = process.env,
): ExtractionQueue | undefined {
  const url = env.AGENTROAM_OPENVIKING_URL;
  const key = env.AGENTROAM_OPENVIKING_API_KEY;
  if (env.AGENTROAM_MEMORY_ENGINE !== "openviking" || env.AGENTROAM_OPENVIKING_AUTO_EXTRACT !== "1"
      || env.AGENTROAM_OPENVIKING_SCOPED !== "1" || !url || !key) return;
  const identity = env.AGENTROAM_OPENVIKING_INSTANCE || url;
  const target = createHash("sha256").update(identity).digest("hex");
  return new ExtractionQueue(join(directory, target), readMessages,
    scope => new OpenVikingTemporaryExtraction(scopedOpenVikingHttp(url, key, scope)), warn);
}
