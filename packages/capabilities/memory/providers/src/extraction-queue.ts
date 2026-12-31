import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { extractThenDelete, type ExtractionMessage, type ExtractionReceipt, type MemoryAccess, type MemoryScopeRef } from "@agent/memory";
import { OpenVikingTemporaryExtraction, scopedOpenVikingHttp } from "./openviking.js";
import { extractionModel, extractWithModel } from "./model-extraction.js";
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
    private readonly extract: (job: Job, messages: readonly ExtractionMessage[],
      checkpoint: (receipt: ExtractionReceipt) => Promise<void>) => Promise<void>,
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
        await this.extract(job, messages, async receipt => {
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

export function memoryExtractionAvailable(env: NodeJS.ProcessEnv): boolean {
  if (env.AGENTROAM_MEMORY_AUTO_EXTRACT === "0") return false;
  if (env.AGENTROAM_MEMORY_ENGINE === "openviking") {
    return env.AGENTROAM_OPENVIKING_AUTO_EXTRACT === "1" && env.AGENTROAM_OPENVIKING_SCOPED === "1"
      && Boolean(env.AGENTROAM_OPENVIKING_URL && env.AGENTROAM_OPENVIKING_API_KEY);
  }
  return Boolean(extractionModel(env) && (env.AGENTROAM_MEMORY_ENGINE === "keyword"
    || (env.AGENTROAM_MEMORY_ENGINE === "wiki" && env.AGENTROAM_WIKI_URL)));
}

export function configuredExtractionQueue(
  directory: string,
  readMessages: (source: ExtractionJobSource) => Promise<ExtractionMessage[] | null>,
  warn: () => void,
  memory: () => MemoryAccess,
  env: NodeJS.ProcessEnv = process.env,
): ExtractionQueue | undefined {
  if (!memoryExtractionAvailable(env)) return;
  if (env.AGENTROAM_MEMORY_ENGINE === "openviking") {
    const url = env.AGENTROAM_OPENVIKING_URL!;
    const key = env.AGENTROAM_OPENVIKING_API_KEY!;
    const target = createHash("sha256").update(env.AGENTROAM_OPENVIKING_INSTANCE || url).digest("hex");
    return new ExtractionQueue(join(directory, target), readMessages, (job, messages, checkpoint) =>
      extractThenDelete(new OpenVikingTemporaryExtraction(scopedOpenVikingHttp(url, key, job.scope)), job.receipt, messages, checkpoint), warn);
  }
  const model = extractionModel(env)!;
  const target = env.AGENTROAM_MEMORY_ENGINE === "wiki"
    ? "wiki-" + createHash("sha256").update(env.AGENTROAM_WIKI_INSTANCE || env.AGENTROAM_WIKI_URL!).digest("hex")
    : "keyword";
  return new ExtractionQueue(join(directory, target), readMessages, async (job, messages, checkpoint) => {
    await extractWithModel(model, memory(), messages, job.scope);
    await checkpoint({ ...job.receipt, stage: "complete" });
  }, warn);
}
