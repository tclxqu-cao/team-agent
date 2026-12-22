import { existsSync } from "node:fs";
import { mkdir, open, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";
import { watch } from "chokidar";
import { openSessionSearch, sessionSearchPath } from "./index.mjs";
import {
  databaseSearchMessages, databaseSearchSessionId, fileSearchSessionId, fileSearchUpdates,
  listDatabaseSessions, sessionSearchRoots, transcriptPaths, transcriptStamp, visibleSearchMessage, withReadOnlyHistory,
} from "./sources.mjs";

const scanInterval = 20_000;
const maxObservedBytes = 4 * 1024 * 1024;
const roots = workerData.roots ?? sessionSearchRoots();
const databases = {
  "customer-agent": join(workerData.baseDir, ".agent-data", "agent.db"),
  opencode: roots.openCode,
  zcode: roots.zcode,
};
const indexPath = sessionSearchPath(workerData.baseDir);
await mkdir(dirname(indexPath), { recursive: true, mode: 0o700 });
await (await open(indexPath, "a", 0o600)).close();
const index = openSessionSearch(indexPath);

const pendingFiles = new Map();
const changedFiles = new Map();
const observedPages = new Map();
const oversizedSnapshots = new Map();
const handled = new Map();
const progress = index.readProgress();
let observedBytes = 0;
let fileDiscoveryAt = 0;
let shouldScanDatabases = true;
let running = false;
let backfilling = true;
let timer;
let nextRunAt = 0;

function schedule(ms) {
  const when = Date.now() + ms;
  if (timer && nextRunAt <= when) return;
  clearTimeout(timer);
  nextRunAt = when;
  timer = setTimeout(() => {
    timer = undefined;
    void run();
  }, ms);
}

function indexUpdate(update) {
  index.write(update);
  progress.set(update.sessionId, {
    stamp: update.stamp,
    file_id: update.fileId ?? "",
    position: update.position ?? 0,
  });
}

function forget(sessionId) {
  index.remove(sessionId);
  progress.delete(sessionId);
}

async function indexFile(job) {
  const sessionId = fileSearchSessionId(job.agent, job.path);
  if (!sessionId) return;
  try {
    const previous = progress.get(sessionId);
    const oversizedStamp = oversizedSnapshots.get(sessionId);
    if (oversizedStamp && transcriptStamp(await stat(job.path), job.agent).stamp === oversizedStamp) return;
    // On upgrade reuse the existing search terms. Only extract the missing preview once.
    let preview = "";
    for await (const update of fileSearchUpdates(job.agent, job.path, previous?.needs_preview ? undefined : previous)) {
      if (update.oversizedSnapshot) {
        oversizedSnapshots.set(sessionId, update.stamp);
        if (oversizedSnapshots.size > 1024) oversizedSnapshots.delete(oversizedSnapshots.keys().next().value);
        console.warn(`[session-search] ${job.agent} transcript exceeds snapshot indexing limit`);
      } else if (previous?.needs_preview && (update.stamp === previous.stamp || update.stamp === previous.stamp + ":partial")) {
        preview = update.messages.findLast(message => message.role === "user")?.text ?? preview;
        if (update.stamp === previous.stamp) {
          index.setPreview(sessionId, preview);
          previous.needs_preview = false;
        }
      } else {
        oversizedSnapshots.delete(sessionId);
        indexUpdate(update);
      }
    }
  } catch {
    // A disappearing/moving path or incomplete native transcript will be
    // reconciled at the next discovery. Do not replace it with an empty result.
  }
}

async function discoverFiles() {
  for (const [agent, root] of Object.entries(roots.files)) {
    if (!existsSync(root)) continue;
    const found = new Set();
    const jobs = [];
    try {
      for await (const path of transcriptPaths(root, agent === "codex" ? 3 : 1)) {
        const sessionId = fileSearchSessionId(agent, path);
        if (!sessionId) continue;
        found.add(sessionId);
        const info = await stat(path).catch(() => null);
        if (!info) continue;
        const { stamp } = transcriptStamp(info, agent);
        const previous = progress.get(sessionId);
        if ((previous?.stamp !== stamp || previous.needs_preview) && oversizedSnapshots.get(sessionId) !== stamp) {
          jobs.push({ agent, path, priority: info.mtimeMs });
        }
      }
      for (const sessionId of index.sources(agent)) {
        if (!found.has(sessionId)) forget(sessionId);
      }
      jobs.sort((a, b) => b.priority - a.priority);
      for (const job of jobs) {
        if (!pendingFiles.has(job.path)) pendingFiles.set(job.path, job);
      }
    } catch {
      // An incomplete directory scan cannot establish that a session vanished.
    }
  }
}

async function indexDatabases() {
  for (const [agent, path] of Object.entries(databases)) {
    if (!path || !existsSync(path)) continue;
    try {
      const sessions = withReadOnlyHistory(path, db => listDatabaseSessions(db, agent));
      const found = new Set();
      for (const session of sessions) {
        const sessionId = databaseSearchSessionId(agent, session.id);
        found.add(sessionId);
        const stamp = `${session.updated}:${session.tail ?? ""}`;
        const previous = progress.get(sessionId);
        if (previous?.stamp === stamp && !previous.needs_preview) continue;
        try {
          withReadOnlyHistory(path, db => {
            const messages = databaseSearchMessages(db, agent, session.id);
            if (previous?.stamp === stamp) {
              let preview = "";
              for (const message of messages) if (message.role === "user") preview = message.text;
              index.setPreview(sessionId, preview);
              previous.needs_preview = false;
            } else {
              indexUpdate({ sessionId, scope: agent, stamp, messages });
            }
          });
        } catch {
          // Native SQLite can be busy during schema upgrades or checkpoints.
        }
        await pause(35);
        await drainFiles(1);
        ingestObservedPages(1);
      }
      for (const sessionId of index.sources(agent)) {
        if (!found.has(sessionId)) forget(sessionId);
      }
    } catch {
      // This source may be unavailable. Other sources and the title search remain usable.
    }
  }
}

async function drainFiles(limit) {
  while (limit-- > 0) {
    const [entry] = changedFiles.size ? changedFiles : pendingFiles;
    if (!entry) return;
    const [path, job] = entry;
    // A running backfill can drain this queue before the scheduled wake-up.
    // Read after chokidar's 50ms change throttle so adjacent appends are included.
    if (job.readyAt > Date.now()) return;
    changedFiles.delete(path);
    pendingFiles.delete(path);
    await indexFile(job);
    await pause(25);
  }
}

function ingestObservedPages(limit) {
  for (const [key, { page, bytes }] of observedPages) {
    if (limit-- === 0) break;
    observedPages.delete(key);
    observedBytes -= bytes;
    if (handled.get(key) === page.stamp) continue;
    const messages = page.messages.flatMap(({ locator, role, text, name }) => visibleSearchMessage(locator, role, text, name));
    indexUpdate({ sessionId: page.sessionId, scope: "observed", stamp: page.stamp, messages, append: !page.complete, latest: page.latest });
    handled.set(key, page.stamp);
    while (handled.size > 2048) handled.delete(handled.keys().next().value);
  }
}

async function run() {
  if (running) return;
  running = true;
  clearTimeout(timer);
  try {
    ingestObservedPages(8);
    await drainFiles(8);
    if (Date.now() >= fileDiscoveryAt) {
      fileDiscoveryAt = Date.now() + scanInterval;
      await discoverFiles();
    }
    if (shouldScanDatabases) {
      shouldScanDatabases = false;
      await indexDatabases();
      setTimeout(() => { shouldScanDatabases = true; schedule(20); }, scanInterval);
    }
    await drainFiles(32);
    if (backfilling && !pendingFiles.size) {
      backfilling = false;
      parentPort.postMessage({ type: "backfillComplete" });
    }
  } finally {
    running = false;
    schedule(changedFiles.size || pendingFiles.size || observedPages.size ? 100 : scanInterval);
  }
}

for (const [agent, root] of Object.entries(roots.files)) {
  const watcher = watch(root, {
    depth: agent === "codex" ? 3 : 1,
    followSymlinks: false,
    ignoreInitial: true,
  });
  const refresh = path => {
    if (!path.endsWith(".jsonl") || !fileSearchSessionId(agent, path)) return;
    // Prioritize a notification about a new user message over startup backfill.
    if (!changedFiles.has(path)) changedFiles.set(path, { agent, path, readyAt: Date.now() + 60 });
    schedule(400);
  };
  const reconcile = () => {
    fileDiscoveryAt = 0;
    schedule(400);
  };
  watcher.on("add", refresh).on("change", refresh).on("unlink", reconcile).on("ready", reconcile)
    .on("error", () => { /* Periodic discovery is still available. */ });
}

parentPort.on("message", page => {
  if (page.type === "preview") {
    try {
      if (page.input === null) index.removePreview(page.sessionId);
      else index.setPreview(page.sessionId, page.input);
    } catch {
      // A busy index is reconciled during the next transcript scan.
    }
    return;
  }
  if (page.type !== "observe") return;
  const key = `${page.sessionId}:${page.key}`;
  if (handled.get(key) === page.stamp) return;
  const bytes = page.messages.reduce((size, message) => size + 2 * (message.text.length + message.locator.length), 0);
  if (bytes > maxObservedBytes) return;
  observedBytes -= observedPages.get(key)?.bytes ?? 0;
  observedPages.delete(key);
  observedPages.set(key, { page, bytes });
  observedBytes += bytes;
  while (observedPages.size > 128 || observedBytes > maxObservedBytes) {
    const [oldest, item] = observedPages.entries().next().value;
    observedBytes -= item.bytes;
    observedPages.delete(oldest);
  }
  schedule(100);
});
schedule(750);
