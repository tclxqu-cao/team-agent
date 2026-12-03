import { Worker } from "node:worker_threads";

const workerSymbol = Symbol.for("agentroam.session-search.worker");
const backfillSymbol = Symbol.for("agentroam.session-search.backfill");

export function startSessionSearchWorker(baseDir, onError) {
  let worker;
  let retry;
  let stopped = false;
  function launch() {
    try {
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
        if (!stopped) retry = setTimeout(launch, 30_000);
      });
    } catch (error) {
      onError(error);
      if (!stopped) retry = setTimeout(launch, 30_000);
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
