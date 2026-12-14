import { Worker } from "node:worker_threads";

const workerSymbol = Symbol.for("agentroam.session-search.worker");
const backfillSymbol = Symbol.for("agentroam.session-search.backfill");
const firstRetryMs = 30_000;
const maxRetryMs = 5 * 60_000;
const stableWorkerMs = 2 * maxRetryMs;

export function startSessionSearchWorker(baseDir, onError) {
  let worker;
  let retry;
  let stopped = false;
  let retryMs = firstRetryMs;
  const retryLaunch = () => {
    if (stopped) return;
    retry = setTimeout(launch, retryMs);
    retryMs = Math.min(retryMs * 2, maxRetryMs);
  };
  function launch() {
    try {
      const startedAt = Date.now();
      const current = new Worker(new URL("./worker.mjs", import.meta.url), {
        workerData: { baseDir },
        resourceLimits: { maxOldGenerationSizeMb: 160 },
      });
      worker = current;
      globalThis[workerSymbol] = current;
      globalThis[backfillSymbol] = true;
      current.on("message", message => {
        if (globalThis[workerSymbol] === current && message.type === "backfillComplete") {
          delete globalThis[backfillSymbol];
        }
      });
      current.once("error", onError);
      current.once("exit", () => {
        if (globalThis[workerSymbol] === current) {
          delete globalThis[workerSymbol];
          delete globalThis[backfillSymbol];
        }
        if (Date.now() - startedAt >= stableWorkerMs) retryMs = firstRetryMs;
        retryLaunch();
      });
    } catch (error) {
      onError(error);
      retryLaunch();
    }
  }
  launch();
  return () => {
    stopped = true;
    clearTimeout(retry);
    if (globalThis[workerSymbol] === worker) {
      delete globalThis[workerSymbol];
      delete globalThis[backfillSymbol];
    }
    return worker?.terminate();
  };
}
