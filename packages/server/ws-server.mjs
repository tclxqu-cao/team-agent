#!/usr/bin/env node
import { startMemoryRuntime } from "@agent/memory-runtime";
import { readMemoryExtractionProfiles } from "./lib/memory/extraction-profiles.mjs";
import { providerMemoryCompletion, startMemoryCompletionBridge } from "./lib/memory/completion-bridge.mjs";
import {
  inspectLocalMemoryModel, localMemoryCompletion, localWikiQueryExpansion, localWikiReranking, memoryComponentsDirectory,
} from "./lib/memory/local-generation.mjs";
import { RemoteAuthorization } from "./lib/remote-control/remote-authorization.mjs";
import { parseProducerRemoteVideoSignal, shouldDropRemoteAudioEvent } from "./lib/remote-control/remote-video-signal.mjs";
import { createDevicePairingGateway } from "./lib/pairing/device-pairing-gateway.mjs";
import { createCloudAuthGateway } from "./lib/cloud-auth-gateway.mjs";
import { createCloudBrowserAccess } from "./lib/cloud-browser-access.mjs";
import { createCloudNodeDirectory } from "./lib/cloud-node-directory.mjs";
import { createCloudNodeHeartbeat, readCloudNodeAccount } from "./lib/cloud-node-heartbeat.mjs";
import { cloudWorkspaceIdentity, createCloudWorkspaces, isCloudWorkspaceProbe } from "./lib/cloud-workspaces.mjs";
import { createMeshGateway, createMeshRuntimeBridge } from "./lib/mesh/mesh-gateway.mjs";
import { createDesktopDiscovery } from "./lib/pairing/desktop-discovery.mjs";
import { createTunnelControlGateway } from "./lib/tunnel/tunnel-control.mjs";
import { createVoiceAsrGateway } from "./lib/voice/voice-asr-gateway.mjs";
import { startSessionSearchWorker } from "./lib/session-search/host.mjs";
import { startTodoCompletionWorker } from "./lib/todo/todo-completion-worker.mjs";
import { webAppCacheControl } from "./lib/pwa/web-app-cache.mjs";
// ws-server.mjs — custom server for @agent/server.
// Serves the Next.js app (API + /web console) and multiplexes a WebSocket
// channel on the SAME port for the remote terminal (PTY) and file services.
//
// Frame protocol:
//   binary frames        → raw PTY bytes for the focused terminal
//   text frames (JSON)   → control protocol ({type, ...} / {type:"...:result", id})
//
// Auth: HttpOnly account session cookie + one-time WebSocket nonce.
//
// Env:
//   PORT              HTTP/WS port           (default 3000)
//   AGENT_DATA_DIR    stable base directory for .agent-data/agent.db
//   AGENT_LOG_DIR     daily NDJSON log directory (default: <AGENT_DATA_DIR>/.agent-data/logs)
//   AGENT_WEB_ALLOWED_ORIGINS comma-separated extra browser origins
//   AGENT_FILE_ROOTS  path-delimited roots for the file workspace (default: filesystem root)
//   AGENT_WEB_ROOTS   path-delimited roots for existing session workspaces (default: home)

import { ViewerFrameFlow } from "./lib/browser-live/viewer-frame-flow.mjs";
import { relayViewerVideoSignal } from "./lib/browser-live/viewer-video-flow.mjs";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import fsSync from "node:fs";
import fsp from "node:fs/promises";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import next from "next";
import { WebSocketServer } from "ws";
import pty from "node-pty";
import chokidar from "chokidar";
import { getDatabase, LiveViewRegistry, PRIMARY_DESKTOP_LIVE_ID, sharedDesktopControl, HostPathPolicy, SQLiteAnonymousWebStore, SQLiteAuthStore, SQLiteProjectStore, SQLiteWebConsoleStore, WebAuthService, installGlobalLogging, encodeLiveFramePacket, readLiveFramePacket, LIVE_FRAME_PACKET_TYPE, MAX_RELAY_SITES, MAX_RELAY_TEXT_LENGTH, MAX_RELAY_IMAGES, MAX_RELAY_IMAGE_LENGTH, logGlobal } from "@agent/core";
import { decodeOsc7Path, selectDefaultShell } from "./shell-platform.mjs";
import { consumeTerminalReadyMarker, createTerminalShellLaunch } from "./shell-integration.mjs";
import {
  createPreviewTicketRegistry,
  inspectTextFile,
  inspectTextFileStatus,
  resolvePreviewResourcePath,
  saveTextFile,
  serveMarkdownPreview,
  servePreviewFile,
} from "./lib/file-workspace/file-preview-service.mjs";
import { isMarkdownPreviewPath } from "./lib/file-workspace/markdown-preview.mjs";
import { aiHubRelayBroadcast, aiHubRelayCapture, aiHubRelayStatus } from "./lib/ai-hub/ai-hub-relay-client.mjs";
import { projectPickerDirectory, projectPickerPaths } from "./lib/file-workspace/project-picker-directory.mjs";

const dev = process.env.NODE_ENV !== "production";
const port = Number(process.env.PORT || 3000);
const dir = path.dirname(fileURLToPath(import.meta.url));

// Next.js 会自动加载 .env.local，但本进程在 Next 启动前就要读 AGENT_* 变量
// （如 AGENT_WEB_ROOTS、AGENT_DATA_DIR），因此这里自行加载同目录的 .env.local。
// 已存在的进程环境变量优先，不被覆盖。
try {
  for (const rawLine of fsSync.readFileSync(path.join(dir, ".env.local"), "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key in process.env) continue;
    process.env[key] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
} catch {}

const serverBaseDir = path.resolve(process.env.AGENT_DATA_DIR?.trim() || dir);
// 全局日志唯一装配点(core 的 installGlobalLogging):绑定按天日志文件
// (YYYY-MM-DD.log)、安装进程级错误 handler、镜像 console.error/warn。
// 目录优先级:AGENT_LOG_DIR > <AGENTROAM_DATA_DIR>/logs(安装形态,默认
// ~/.agentroam/logs) > <serverBaseDir>/.agent-data/logs(历史位置)。
// 桌面壳是长驻网关,记录后不退出。
const serverLogDir = path.resolve(
  process.env.AGENT_LOG_DIR?.trim()
  || (process.env.AGENTROAM_DATA_DIR?.trim() ? path.join(process.env.AGENTROAM_DATA_DIR.trim(), "logs") : "")
  || path.join(serverBaseDir, ".agent-data", "logs"),
);
const globalLogger = installGlobalLogging({
  dir: serverLogDir,
  source: "server",
  minLevel: "info",
  handlers: { exitOnUncaughtException: false },
});
globalLogger.info("server booting", { port, dev, serverBaseDir, logDir: serverLogDir, node: process.version });
const anonymousWebStore = new SQLiteAnonymousWebStore(serverBaseDir);
const consoleStore = new SQLiteWebConsoleStore(serverBaseDir);
const projectStore = new SQLiteProjectStore(serverBaseDir);
consoleStore.markStaleTerminalsExited(new Date().toISOString());
const filePathPolicy = HostPathPolicy.fromEnvironment(process.env.AGENT_FILE_ROOTS, path.parse(os.homedir()).root);
const roots = filePathPolicy.roots;
const sessionWorkspacePathPolicy = HostPathPolicy.fromEnvironment(process.env.AGENT_WEB_ROOTS, os.homedir());
const [projectPickerInitialPath] = new HostPathPolicy([projectPickerDirectory(dir)]).roots;
const projectPathPolicy = projectPickerPaths(projectPickerInitialPath, sessionWorkspacePathPolicy);
const previewTickets = createPreviewTicketRegistry();
const liveViewRegistry = new LiveViewRegistry();
const desktopControl = sharedDesktopControl();

// bun install drops the executable bit on node-pty's prebuilt spawn-helper,
// which makes every pty.spawn fail with "posix_spawnp failed". Repair on boot
// (same fix as packages/cli repairNativeRuntimePermissions, for the dev path).
try {
  if (process.platform !== "win32") {
    const { createRequire } = await import("node:module");
    const nodePtyRoot = path.dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
    const helper = path.join(nodePtyRoot, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper");
    if (fsSync.existsSync(helper) && !(fsSync.statSync(helper).mode & 0o111)) fsSync.chmodSync(helper, 0o755);
  }
} catch { /* best effort — pty.spawn reports its own error */ }

function clampInt(v, min, max, dflt) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

// ── scrollback ring buffer (bytes) ──────────────────────────────────────────
class Scrollback {
  constructor(maxBytes = 512 * 1024) {
    this.maxBytes = maxBytes;
    /** @type {Buffer[]} */
    this.chunks = [];
    this.total = 0;
  }
  /** @returns {Buffer} the appended copy (for fanning out) */
  append(data) {
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    this.chunks.push(buf);
    this.total += buf.byteLength;
    while (this.total > this.maxBytes && this.chunks.length > 1) {
      this.total -= this.chunks.shift().byteLength;
    }
    if (this.chunks.length === 1 && this.chunks[0].byteLength > this.maxBytes) {
      this.chunks[0] = this.chunks[0].subarray(this.chunks[0].byteLength - this.maxBytes);
      this.total = this.maxBytes;
    }
    return buf;
  }
  snapshot() {
    return Buffer.concat(this.chunks, this.total);
  }
}

// ── persistent terminal sessions (survive client reconnects) ────────────────
/** @type {Map<string, TerminalSession>} */
const terminals = new Map();
const TERMINAL_IDLE_MS = 2 * 60 * 60 * 1000;

// ── terminal cwd tracking (foreground process group, not parent shell) ──────
const CWD_POLL_MS = 1500;

async function lsofCwd(pid) {
  try {
    const { stdout } = await execFileAsync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { timeout: 3000 });
    // lines: "p<pid>", "c<cmd>", "n<cwd>"; take the n line
    const m = stdout.split("\n").find((l) => l.startsWith("n"));
    return m ? m.slice(1) : null;
  } catch {
    return null;
  }
}

async function readProcessCwd(shellPid) {
  if (process.platform === "win32") return null;
  let foregroundPgid = shellPid;
  try {
    // tpgid is the foreground process-group leader for the PTY. While an
    // Agent TUI is running it points at opencode/codex/claude, not zsh.
    const { stdout } = await execFileAsync("/bin/ps", ["-o", "tpgid=", "-p", String(shellPid)], { timeout: 3000 });
    const parsed = Number.parseInt(stdout.trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) foregroundPgid = parsed;
  } catch {}

  // `bun run tui` / `npm exec` keep a wrapper as the process-group leader;
  // the actual Agent is a deeper child in the SAME foreground group and may
  // chdir independently. Prefer deepest group members, then the leader/shell.
  try {
    const { stdout } = await execFileAsync("/bin/ps", ["-axo", "pid=,ppid=,pgid="], { timeout: 3000 });
    const members = stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter(([pid, ppid, pgid]) => Number.isInteger(pid) && Number.isInteger(ppid) && pgid === foregroundPgid)
      .map(([pid, ppid]) => ({ pid, ppid }));
    const byPid = new Map(members.map((p) => [p.pid, p]));
    const depthOf = (p) => {
      let depth = 0;
      let cursor = p;
      const seen = new Set();
      while (cursor && byPid.has(cursor.ppid) && !seen.has(cursor.ppid)) {
        seen.add(cursor.ppid);
        cursor = byPid.get(cursor.ppid);
        depth++;
      }
      return depth;
    };
    members.sort((a, b) => depthOf(b) - depthOf(a) || b.pid - a.pid);
    for (const member of members.slice(0, 6)) {
      const cwd = await lsofCwd(member.pid);
      if (cwd) return cwd;
    }
  } catch {}

  const leaderCwd = await lsofCwd(foregroundPgid);
  if (leaderCwd) return leaderCwd;
  return foregroundPgid === shellPid ? null : lsofCwd(shellPid);
}

function watchTerminalCwd(session, onCwd) {
  let last = null;
  const timer = setInterval(async () => {
    if (session.exited || !terminals.has(session.id)) {
      clearInterval(timer);
      return;
    }
    if (session.cwdWatchers.size === 0) return;
    const cwd = await readProcessCwd(session.pid);
    if (cwd && cwd !== last) {
      last = cwd;
      onCwd(cwd);
    }
  }, CWD_POLL_MS);
  timer.unref?.();
}

const { execFile } = await import("node:child_process");
const execFileAsync = (cmd, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, opts ?? {}, (err, stdout, stderr) => {
      if (err && !stdout) return reject(err);
      resolve({ stdout, stderr, exitCode: err?.code ?? 0 });
    });
  });

/**
 * @typedef {{id:string, userId:string, pid:number, cwd:string|null, pty:import('node-pty').IPty, scrollback:Scrollback,
 *            size:{cols:number,rows:number}, watchers:Set<(b:Uint8Array)=>void>,
 *            shell:string, exited:boolean, closed:boolean, cwdWatchers:Set<(cwd:string)=>void>, inputOwner:string|null, oscTail:string,
 *            ready:boolean, readyTail:string, readyWatchers:Set<()=>void>, initialCommand:string, initialCommandSent:boolean}} TerminalSession
 */

function markTerminalReady(session) {
  if (session.ready) return;
  session.ready = true;
  if (session.initialCommand && !session.initialCommandSent) {
    session.initialCommandSent = true;
    session.pty.write(`${session.initialCommand}\r`);
  }
  for (const notify of [...session.readyWatchers]) {
    try { notify(); } catch {}
  }
  session.readyWatchers.clear();
}

/** @returns {TerminalSession} */
function startTerminal(id, { userId, cols = 80, rows = 24, cwd, requireCwd = false, command, initialCommand } = {}) {
  const existing = terminals.get(id);
  if (existing && !existing.exited) return existing;
  if (requireCwd && (!path.isAbsolute(cwd) || !fsSync.statSync(cwd, { throwIfNoEntry: false })?.isDirectory())) {
    throw Object.assign(new Error("会话目录不存在或不可用"), { code: "EINVAL" });
  }
  const queuedCommand = typeof initialCommand === "string"
    && initialCommand.length <= 1000
    && !/[\r\n\0]/.test(initialCommand)
    ? initialCommand
    : "";

  const shell = selectDefaultShell();
  const launch = createTerminalShellLaunch({ shell, command, serverBaseDir, homeDir: os.homedir(), env: process.env });
  const initialCwd = cwd && fsSync.existsSync(cwd) ? path.resolve(cwd) : os.homedir();
  const p = pty.spawn(shell, launch.args, {
    name: "xterm-256color",
    cols: clampInt(cols, 2, 500, 80),
    rows: clampInt(rows, 2, 300, 24),
    cwd: initialCwd,
    env: launch.env,
  });

  /** @type {TerminalSession} */
  const session = {
    id,
    userId,
    pid: p.pid,
    cwd: initialCwd,
    shell,
    pty: p,
    scrollback: new Scrollback(),
    size: { cols, rows },
    watchers: new Set(),
    cwdWatchers: new Set(),
    inputOwner: null,
    closed: false,
    oscTail: "",
    ready: false,
    readyTail: "",
    readyWatchers: new Set(),
    initialCommand: queuedCommand,
    initialCommandSent: false,
    exited: false,
  };
  watchTerminalCwd(session, (cwd2) => {
    session.cwd = cwd2;
    consoleStore.updateTab(session.id, session.userId, { currentCwd: cwd2, lastActiveAt: new Date().toISOString() });
    for (const cb of [...session.cwdWatchers]) {
      try { cb(cwd2); } catch {}
    }
  });

  p.onData((data) => {
    if (!session.ready) {
      const readiness = consumeTerminalReadyMarker(session.readyTail, data);
      session.readyTail = readiness.tail;
      if (readiness.ready) markTerminalReady(session);
    }
    captureShellHistory(session, data);
    const copy = session.scrollback.append(data);
    for (const send of [...session.watchers]) {
      try { send(new Uint8Array(copy)); } catch {}
    }
  });
  p.onExit(({ exitCode }) => {
    session.exited = true;
    if (!session.closed) consoleStore.updateTab(session.id, session.userId, { status: "exited", exitedAt: new Date().toISOString(), lastActiveAt: new Date().toISOString() });
    // Tell attached clients the process is gone — otherwise the tab lives on
    // as an unresponsive zombie (no input, no output) until a page refresh.
    for (const conn of connections) {
      if (conn.attachedTo.has(id)) conn.sendJson({ type: "term:exited", id, code: exitCode });
    }
    for (const cb of [...session.cwdWatchers]) {
      try { cb(null); } catch {}
    }
    session.cwdWatchers.clear();
    session.readyWatchers.clear();
    const note = Buffer.from(`\r\n\x1b[90m[process exited with code ${exitCode}]\x1b[0m\r\n`, "utf8");
    session.scrollback.append(note);
    for (const send of [...session.watchers]) {
      try { send(new Uint8Array(note)); } catch {}
    }
    session.watchers.clear();
    terminals.delete(id);
  });
  // reap forgotten sessions even without an exit event
  setTimeout(() => {
    if (terminals.get(id) === session && !session.exited) {
      try { p.kill(); } catch {}
    }
  }, TERMINAL_IDLE_MS).unref?.();

  terminals.set(id, session);
  if (!launch.waitsForReady) markTerminalReady(session);
  return session;
}

function captureShellHistory(session, data) {
  const combined = session.oscTail + data;
  // 633;C;<b64 command>;<b64 cwd>[;<exit code>] — the exit code field is sent
  // by the zsh precmd hook; absent for reports from older hooks.
  const regex = /\x1b]633;C;([^;\x07]+);([^;\x07]+)(?:;(\d+))?\x07/g;
  let match;
  let lastEnd = 0;
  while ((match = regex.exec(combined))) {
    lastEnd = regex.lastIndex;
    try {
      const command = Buffer.from(match[1], "base64").toString("utf8");
      const cwd = Buffer.from(match[2], "base64").toString("utf8");
      const exitCode = match[3] !== undefined ? Number(match[3]) : null;
      if (command.trim()) consoleStore.addHistory(session.userId, session.id, command, cwd, new Date().toISOString(), exitCode);
    } catch {}
  }
  const cwdRegex = /\x1b]7;(file:\/\/[^\x07\x1b]+)(?:\x07|\x1b\\)/g;
  while ((match = cwdRegex.exec(combined))) {
    lastEnd = Math.max(lastEnd, cwdRegex.lastIndex);
    const cwd = decodeOsc7Path(match[1]);
    if (!cwd || cwd === session.cwd) continue;
    session.cwd = cwd;
    consoleStore.updateTab(session.id, session.userId, { currentCwd: cwd, lastActiveAt: new Date().toISOString() });
    for (const callback of [...session.cwdWatchers]) {
      try { callback(cwd); } catch {}
    }
  }
  const lastEscape = combined.lastIndexOf("\x1b]");
  session.oscTail = lastEscape >= lastEnd ? combined.slice(lastEscape).slice(-4096) : "";
}

// ── filesystem service ───────────────────────────────────────────────────────
function assertAllowed(absPath, userId) {
  try {
    return filePathPolicy.assertAllowed(absPath);
  } catch (error) {
    if (error?.code !== "PATH_OUTSIDE_ROOT") throw error;
    // An existing terminal is an additional workspace on the owner's host.
    const activeCwds = [...terminals.values()].filter((s) => s.userId === userId).map((s) => s.cwd).filter(Boolean);
    if (activeCwds.length === 0) throw error;
    return new HostPathPolicy(activeCwds).assertAllowed(absPath);
  }
}

async function fsList(dirPath, userId) {
  const abs = assertAllowed(dirPath, userId);
  const dirents = await fsp.readdir(abs, { withFileTypes: true });
  const entries = [];
  for (const dent of dirents) {
    if (dent.name === ".DS_Store") continue;
    let size = 0, mtime = 0;
    try {
      const st = await fsp.stat(path.join(abs, dent.name));
      size = st.size;
      mtime = st.mtimeMs;
    } catch { /* broken symlink etc. */ }
    entries.push({ name: dent.name, dir: dent.isDirectory(), symlink: dent.isSymbolicLink(), size, mtime });
  }
  entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  return entries;
}

const MAX_READ_CHUNK = 256 * 1024;

const MIME_BY_EXT = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8", xml: "application/xml; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  md: "text/markdown; charset=utf-8", markdown: "text/markdown; charset=utf-8",
  mdown: "text/markdown; charset=utf-8", mkdn: "text/markdown; charset=utf-8",
  mdx: "text/markdown; charset=utf-8", txt: "text/plain; charset=utf-8",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", bmp: "image/bmp", ico: "image/x-icon", svg: "image/svg+xml",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", m4v: "video/x-m4v",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg",
  pdf: "application/pdf",
};

const PLAIN_TEXT_EXTS = new Set([
  "ts", "tsx", "jsx", "cjs", "scss", "yml", "yaml", "toml", "sh", "zsh", "bash",
  "py", "rb", "go", "rs", "java", "kt", "c", "h", "cpp", "hpp", "sql", "env",
  "gitignore", "log", "conf", "properties", "gradle", "lock", "vue", "svelte", "astro",
  "graphql", "prisma", "proto",
]);

function mimeFor(p) {
  const ext = p.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXT[ext] ?? (PLAIN_TEXT_EXTS.has(ext) ? "text/plain; charset=utf-8" : "application/octet-stream");
}

async function fsRead(filePath, offset = 0, length = MAX_READ_CHUNK, userId) {
  const abs = assertAllowed(filePath, userId);
  const st = await fsp.stat(abs);
  if (!st.isFile()) throw Object.assign(new Error("not a regular file"), { code: "EISDIR" });
  const off = clampInt(offset, 0, st.size, 0);
  const len = clampInt(length, 1, MAX_READ_CHUNK, MAX_READ_CHUNK);
  const buf = Buffer.alloc(Math.min(len, st.size - off));
  if (buf.byteLength > 0) {
    const fh = await fsp.open(abs, "r");
    try {
      await fh.read(buf, 0, buf.byteLength, off);
    } finally {
      await fh.close();
    }
  }
  return { data: buf.toString("base64"), offset: off, bytes: buf.byteLength, eof: off + buf.byteLength >= st.size, size: st.size };
}

// ── per-connection file watchers ────────────────────────────────────────────
// SHALLOW watching only (depth: 1 = direct children). Deep recursive watches
// from $HOME explode the fd table (EMFILE crashes the process); the tree UI
// subscribes each expanded directory individually, so per-directory shallow
// watchers cover the whole visible depth at bounded cost.
// Current-level watching only. Do not ignore dotfiles: .env/.gitignore/etc.
// are real editable files and must refresh in the tree. Socket/pid files are
// not useful previews and can fail native watch setup.
const WATCH_IGNORED = [/\.(sock|pid)$/i];
const MAX_WATCHERS_PER_CONN = 40;
/** @type {Map<string, {watcher: any, lastUse: number}>} path → shared watcher */
const globalWatchers = new Map();
const MAX_TOTAL_WATCHERS = 120;

function getSharedWatcher(abs) {
  const existing = globalWatchers.get(abs);
  if (existing) {
    existing.lastUse = Date.now();
    return existing.watcher;
  }
  // LRU: retire the least recently used when full
  if (globalWatchers.size >= MAX_TOTAL_WATCHERS) {
    let oldestPath = null, oldestUse = Infinity;
    for (const [p, meta] of globalWatchers) {
      if (meta.lastUse < oldestUse) { oldestUse = meta.lastUse; oldestPath = p; }
    }
    if (oldestPath) {
      const meta = globalWatchers.get(oldestPath);
      meta.watcher.close().catch(() => {});
      globalWatchers.delete(oldestPath);
    }
  }
  const watcher = chokidar.watch(abs, {
    ignoreInitial: true,
    ignored: WATCH_IGNORED,
    depth: 0,
    ignorePermissionErrors: true,
    followSymlinks: false,
    awaitWriteFinish: { stabilityThreshold: 300 },
  });
  watcher.on("error", (err) => {
    // unreadable sockets/devices/etc. — non-fatal, keep the watcher alive
    globalLogger.warn("[ws-gate] watch error (ignored)", err, { code: err.code });
    console.warn("[ws-gate] watch error (ignored):", err.code ?? err.message);
  });
  watcher.on("all", () => {}); // ensure handle stays warm; routing is done below
  globalWatchers.set(abs, { watcher, lastUse: Date.now() });
  return watcher;
}

function watchPath(conn, target) {
  const abs = assertAllowed(target, conn.principal.userId);
  if (!conn.watchers.has(abs)) {
    if (conn.watchers.size >= MAX_WATCHERS_PER_CONN) {
      throw Object.assign(new Error("watcher limit reached"), { code: "ELIMIT" });
    }
    const watcher = getSharedWatcher(abs);
    // route this directory's events to THIS connection
    let queued = new Set();
    let timer = null;
    const onAll = (_event, p) => {
      queued.add(p);
      if (!timer) timer = setTimeout(() => {
        timer = null;
        const events = [...queued].map((p2) => ({ path: p2 }));
        queued.clear();
        conn.sendJson({ type: "fs:event", watched: abs, events });
      }, 250);
    };
    watcher.on("all", onAll);
    conn.watchers.set(abs, { watcher, onAll });
  }
  return { watching: abs };
}

async function unwatchPath(conn, target) {
  const abs = path.resolve(target);
  const rec = conn.watchers.get(abs);
  if (rec) {
    try { rec.watcher.removeListener("all", rec.onAll); } catch {}
    conn.watchers.delete(abs);
  }
}

// ── WebSocket connections ───────────────────────────────────────────────────
/** @type {Set<any>} */
const connections = new Set();

// ── Live-frame intake diagnostics (network vs implementation post-analysis) ──
// Producer side: frames arriving from a capture source per live session.
// Gaps here mean capture/encoding problems; healthy intake with relay drops
// or rising ack latency means the network or the viewer is the bottleneck.
const REMOTE_VIDEO_TRACE = process.env.AGENT_REMOTE_VIDEO_TRACE === "1";
const REMOTE_FRAME_GAP_WARN_MS = 5_000;
const liveFrameIntake = new Map();
function recordLiveFrameIntake(sessionId, sequence, byteLength) {
  const now = Date.now();
  const stats = liveFrameIntake.get(sessionId) ?? { frames: 0, bytes: 0, firstAt: now, lastAt: 0, lastSeq: null, maxGapMs: 0 };
  const gapMs = stats.lastAt ? now - stats.lastAt : 0;
  stats.frames += 1; stats.bytes += byteLength;
  stats.maxGapMs = Math.max(stats.maxGapMs, stats.lastAt ? gapMs : 0);
  stats.lastAt = now; stats.lastSeq = sequence;
  liveFrameIntake.set(sessionId, stats);
  if (REMOTE_VIDEO_TRACE) {
    logGlobal("info", "live-view", "live frame intake", undefined, { sessionId, sequence, bytes: byteLength, gapMs: gapMs || null });
  }
  if (stats.lastAt && gapMs >= REMOTE_FRAME_GAP_WARN_MS) {
    logGlobal("warn", "live-view", "live frame gap", undefined, { sessionId, gapMs, sequence, totalFrames: stats.frames });
  }
}
setInterval(() => {
  const now = Date.now();
  for (const [sessionId, stats] of liveFrameIntake) {
    if (now - stats.lastAt > 120_000) { liveFrameIntake.delete(sessionId); continue; }
    if (now - stats.lastAt < 60_000) continue;
    logGlobal("info", "live-view", "live frame intake stalled", undefined, { sessionId, ...stats });
  }
}, 60_000).unref();

function makeConn(ws) {
  /** Per-connection JPEG relay accounting for post-hoc network analysis. */
  const browserFrameRelay = { offered: 0, sent: 0, dropped: 0, paused: 0, acked: 0, bytes: 0, lastAckMs: null, maxAckMs: null, sentAt: null, lastLogAt: 0 };
  const browserFrameFlow = new ViewerFrameFlow(
    ({ channelId, sequence, bytes }) => {
      browserFrameRelay.sent += 1;
      browserFrameRelay.bytes += bytes.byteLength;
      browserFrameRelay.sentAt = { channelId, sequence, at: Date.now() };
      ws.send(encodeLiveFramePacket({
        type: LIVE_FRAME_PACKET_TYPE.watcherFrame, channelId, sequence, payload: bytes,
      }), () => browserFrameFlow.flush());
    },
    () => ws.readyState === ws.OPEN && ws.bufferedAmount === 0,
    { maxFrames: 3, maxBytes: 256 * 1024 },
  );
  const desktopPreviewFlow = new ViewerFrameFlow(
    ({ channelId, sequence, bytes }) => ws.send(encodeLiveFramePacket({
      type: LIVE_FRAME_PACKET_TYPE.watcherFrame, channelId, sequence, payload: bytes,
    }), () => desktopPreviewFlow.flush()),
    () => ws.readyState === ws.OPEN && ws.bufferedAmount === 0,
    { maxFrames: 2, maxBytes: 256 * 1024 },
  );
  return {
    id: randomBytes(8).toString("hex"),
    ws,
    principal: null,
    watchers: new Map(),
    /** terminal ids this connection forwards output for */
    attachedTo: new Set(),
    /** the session binary frames write to */
    focusId: null,
    /** id → forwarding fn registered into session.watchers (stable refs) */
    forwards: new Map(),
    /** id → cwd forwarding fn registered into session.cwdWatchers */
    cwdForwards: new Map(),
    /** id → ready forwarding fn registered into session.readyWatchers */
    readyForwards: new Map(),
    nextChannelId: 1,
    terminalToChannel: new Map(),
    channelToTerminal: new Map(),
    browserPeer: null,
    desktopPreviewPeer: null,
    desktopPreviewChannel: null,
    desktopPreviewFlow,
    desktopPreviewInterval: 250,
    desktopPreviewLastSent: 0,
    browserFrameFlow,
    browserFrameRelay,
    browserSessionToChannel: new Map(),
    browserChannelToSession: new Map(),
    sendJson(obj) { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); },
    sendTerminal(terminalId, bytes, replay = false) {
      if (ws.readyState !== ws.OPEN) return;
      const channelId = assignChannel(this, terminalId);
      const payload = Buffer.from(bytes);
      const frame = Buffer.allocUnsafe(6 + payload.byteLength);
      frame[0] = 1; frame[1] = replay ? 6 : 2; frame.writeUInt32BE(channelId, 2); payload.copy(frame, 6);
      ws.send(frame);
    },
    sendTerminalReset(terminalId) {
      if (ws.readyState !== ws.OPEN) return;
      const channelId = assignChannel(this, terminalId);
      const frame = Buffer.allocUnsafe(6);
      frame[0] = 1; frame[1] = 3; frame.writeUInt32BE(channelId, 2);
      ws.send(frame);
    },
    sendBrowserFrame(browserSessionId, sequence, bytes) {
      if (ws.readyState !== ws.OPEN) return;
      const relay = this.browserFrameRelay;
      relay.offered += 1;
      const outcome = browserFrameFlow.offer({
        channelId: assignBrowserChannel(this, browserSessionId), sequence, bytes,
      });
      // "dropped" = the viewer outran the producer: a newer frame replaced this
      // one before it went out — downstream bandwidth or slow viewer decode.
      if (outcome === "dropped") relay.dropped += 1;
      if (outcome === "paused") relay.paused += 1;
      maybeLogBrowserFrameRelay(this, outcome === "sent" ? null : outcome);
    },
  };
}

function maybeLogBrowserFrameRelay(conn, reason = null, force = false) {
  const relay = conn.browserFrameRelay;
  const now = Date.now();
  if (!force && !reason && now - relay.lastLogAt < 5_000) return;
  if (relay.offered === 0 || (!force && now - relay.lastLogAt < 1_000)) return;
  relay.lastLogAt = now;
  const flow = conn.browserFrameFlow.snapshot();
  const dropRatio = relay.offered > 0 ? relay.dropped / relay.offered : 0;
  logGlobal(dropRatio >= 0.2 || (relay.maxAckMs ?? 0) >= 1_000 ? "warn" : "info", "live-view", "live relay sample", undefined, {
    connId: conn.id, sessionId: conn.browserPeer?.watchedSessionId ?? null,
    reason, offered: relay.offered, sent: relay.sent, dropped: relay.dropped, paused: relay.paused,
    acked: relay.acked, dropRatio, bytes: relay.bytes, lastAckMs: relay.lastAckMs, maxAckMs: relay.maxAckMs,
    unacked: flow.inFlightFrames, queuedBytes: flow.inFlightBytes, hasLatest: flow.hasLatest,
    requireAck: flow.requireAck, pausedFlow: flow.paused, wsBufferedAmount: conn.ws.bufferedAmount,
  });
}

function assignChannel(conn, terminalId) {
  const existing = conn.terminalToChannel.get(terminalId);
  if (existing) return existing;
  const channelId = conn.nextChannelId++;
  conn.terminalToChannel.set(terminalId, channelId);
  conn.channelToTerminal.set(channelId, terminalId);
  return channelId;
}

function assignBrowserChannel(conn, browserSessionId) {
  const existing = conn.browserSessionToChannel.get(browserSessionId);
  if (existing) return existing;
  const channelId = conn.nextChannelId++;
  conn.browserSessionToChannel.set(browserSessionId, channelId);
  conn.browserChannelToSession.set(channelId, browserSessionId);
  return channelId;
}

function requireOwnedTerminal(conn, id) {
  const session = terminals.get(id);
  if (!session || session.userId !== conn.principal?.userId) {
    throw Object.assign(new Error("no such terminal"), { code: "ENOSESSION" });
  }
  return session;
}

function detachTerminal(conn, id) {
  const session = terminals.get(id);
  const fwd = conn.forwards.get(id);
  const cwdFwd = conn.cwdForwards.get(id);
  const readyFwd = conn.readyForwards.get(id);
  if (session && fwd) session.watchers.delete(fwd);
  if (session && cwdFwd) session.cwdWatchers.delete(cwdFwd);
  if (session && readyFwd) session.readyWatchers.delete(readyFwd);
  conn.forwards.delete(id);
  conn.cwdForwards.delete(id);
  conn.readyForwards.delete(id);
  conn.attachedTo.delete(id);
  const channelId = conn.terminalToChannel.get(id);
  if (channelId) conn.channelToTerminal.delete(channelId);
  conn.terminalToChannel.delete(id);
  if (conn.focusId === id) conn.focusId = null;
}

function toWebProject(project) {
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    created: project.created,
    updated: project.updated,
  };
}

async function requireProject(id) {
  const project = typeof id === "string" ? await projectStore.get(id) : null;
  if (!project) throw Object.assign(new Error("项目不存在"), { code: "PROJECT_NOT_FOUND" });
  return project;
}

const requestHandlers = {
  "hello": async () => ({
    roots: roots.map((r) => ({ path: r, label: path.basename(r) || r })),
    home: os.homedir(),
    platform: process.platform,
  }),

  "term:start": async (msg, conn) => {
    const id = msg.id || `t-${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
    if (terminals.has(id)) requireOwnedTerminal(conn, id);
    const existingTabs = consoleStore.listTabs(conn.principal.userId);
    const existingTab = existingTabs.find((tab) => tab.id === id);
    const liveCount = existingTabs.filter((tab) => tab.status === "active" || tab.status === "detached").length;
    if (!existingTab && liveCount >= 8) throw Object.assign(new Error("terminal limit reached"), { code: "ELIMIT" });
    const requestedCwd = typeof msg.cwd === "string" ? msg.cwd : undefined;
    const session = startTerminal(id, {
      ...msg,
      cwd: requestedCwd ?? (existingTab?.currentCwd || existingTab?.startCwd),
      requireCwd: requestedCwd !== undefined,
      initialCommand: existingTab ? undefined : msg.initialCommand,
      userId: conn.principal.userId,
    });
    detachTerminal(conn, id); // idempotent re-attach

    const channelId = assignChannel(conn, id);
    const now = new Date().toISOString();
    if (!existingTab) consoleStore.createTab({ id, userId: conn.principal.userId, title: msg.title || `Terminal ${existingTabs.length + 1}`, shell: session.shell, startCwd: session.cwd || os.homedir(), currentCwd: session.cwd || os.homedir(), status: "active", sortOrder: existingTabs.length, createdAt: now, lastActiveAt: now, exitedAt: null, closedAt: null });
    else consoleStore.updateTab(id, conn.principal.userId, { status: "active", lastActiveAt: now, exitedAt: null, closedAt: null });

    const forward = (bytes) => conn.sendTerminal(id, bytes);
    session.watchers.add(forward);
    conn.forwards.set(id, forward);
    conn.attachedTo.add(id);
    conn.focusId = id;

    // forward cwd changes so the UI file tree can follow the terminal
    const cwdForward = (cwd) => {
      conn.sendJson({ type: "term:cwd", id, cwd });
    };
    session.cwdWatchers.add(cwdForward);
    conn.cwdForwards.set(id, cwdForward);

    const readyForward = () => conn.sendJson({ type: "term:ready", id });
    if (!session.ready) {
      session.readyWatchers.add(readyForward);
      conn.readyForwards.set(id, readyForward);
    }

    // best-effort immediate cwd (shell may not have cd'd yet → home)
    let currentCwd = session.cwd;
    try {
      const detectedCwd = await readProcessCwd(session.pid);
      if (detectedCwd) currentCwd = session.cwd = detectedCwd;
    } catch {}

    // Queue replay after the RPC response. WebSocket frame ordering then lets a
    // new client install its channel subscription before reset + scrollback.
    setImmediate(() => {
      if (!conn.attachedTo.has(id)) return;
      conn.sendTerminalReset(id);
      const snap = session.scrollback.snapshot();
      if (snap.byteLength > 0) conn.sendTerminal(id, new Uint8Array(snap), msg.replayFrames === true);
    });
    return { sessionId: id, channelId, cols: session.size.cols, rows: session.size.rows, cwd: currentCwd, ready: session.ready };
  },

  "term:list": async (_msg, conn) => ({ tabs: consoleStore.listTabs(conn.principal.userId) }),

  "term:rename": async (msg, conn) => {
    requireOwnedTerminal(conn, msg.id);
    consoleStore.updateTab(msg.id, conn.principal.userId, { title: String(msg.title || "Terminal").slice(0, 80), lastActiveAt: new Date().toISOString() });
    return { id: msg.id, title: String(msg.title || "Terminal").slice(0, 80) };
  },

  "term:reorder": async (msg, conn) => {
    const ids = Array.isArray(msg.ids) ? msg.ids : [];
    ids.forEach((id, index) => { requireOwnedTerminal(conn, id); consoleStore.updateTab(id, conn.principal.userId, { sortOrder: index }); });
    return { ids };
  },

  "term:cwd": async (msg, conn) => {
    const session = requireOwnedTerminal(conn, msg.id || "");
    const cwd = await readProcessCwd(session.pid);
    return { cwd };
  },

  "term:set-cwd": async (msg, conn) => { const session=requireOwnedTerminal(conn,msg.id||conn.focusId||"");const cwd=String(msg.cwd||"");if(!cwd)throw Object.assign(new Error("invalid cwd"),{code:"EINVAL"});session.cwd=cwd;consoleStore.updateTab(session.id,session.userId,{currentCwd:cwd,lastActiveAt:new Date().toISOString()});return{cwd}; },

  "term:focus": async (msg, conn) => {
    const session = requireOwnedTerminal(conn, msg.id);
    if (session.inputOwner && session.inputOwner !== conn.id && !msg.force) throw Object.assign(new Error("terminal input owned by another device"), { code: "EWRITELOCK" });
    session.inputOwner = conn.id;
    conn.focusId = msg.id;
    return { focusId: msg.id, writeOwner: conn.id };
  },

  "term:request-write": async (msg, conn) => { const session = requireOwnedTerminal(conn, msg.id); session.inputOwner = conn.id; conn.focusId = msg.id; return { focusId: msg.id, writeOwner: conn.id }; },

  "term:input": async (msg, conn) => {
    const id = msg.id || conn.focusId;
    const session = requireOwnedTerminal(conn, id || "");
    if (session.inputOwner && session.inputOwner !== conn.id) throw Object.assign(new Error("terminal is read-only"), { code: "EWRITELOCK" });
    session.inputOwner = conn.id;
    session.pty.write(String(msg.data ?? ""));
    return null;
  },

  "term:resize": async (msg, conn) => {
    const id = msg.id || conn.focusId;
    if (!id) return null;
    const session = requireOwnedTerminal(conn, id);
    const cols = clampInt(msg.cols, 2, 500, session.size.cols);
    const rows = clampInt(msg.rows, 2, 300, session.size.rows);
    session.size = { cols, rows };
    try { session.pty.resize(cols, rows); } catch {}
    return null;
  },

  "term:detach": async (msg, conn) => {
    const id = msg.id || conn.focusId;
    if (id) { requireOwnedTerminal(conn, id); detachTerminal(conn, id); }
    return null;
  },

  "ping": async () => ({ pong: true, t: Date.now() }),

  "browser:list": async (_msg, conn) => ({
    sessions: liveViewRegistry.list(conn.browserPeer),
    ...(conn.principal.userId === desktopOwnerId ? { desktopActivity: desktopControl.snapshot() } : {}),
  }),
  "browser:publish": async (msg, conn) => {
    if (typeof msg.sessionId === "string" && msg.sessionId.trim() === PRIMARY_DESKTOP_LIVE_ID) {
      throw Object.assign(new Error("本机桌面由远程授权服务提供"), { code: "EWRITELOCK" });
    }
    const session = liveViewRegistry.publish(conn.browserPeer, msg);
    return { session, channelId: assignBrowserChannel(conn, session.id) };
  },
  "browser:frame": async (msg, conn) => {
    const data = typeof msg.data === "string" ? Buffer.from(msg.data, "base64") : msg.data;
    recordLiveFrameIntake(msg.sessionId, msg.sequence, data.byteLength);
    return liveViewRegistry.updateFrame(conn.browserPeer, {
      ...msg,
      data,
    });
  },
  "browser:desktop-watch": async (msg, conn) => {
    if (msg.sessionId !== PRIMARY_DESKTOP_LIVE_ID || conn.principal.userId !== desktopOwnerId) {
      throw Object.assign(new Error("桌面画面不可用"), { code: "ENOENT" });
    }
    conn.desktopPreviewInterval = msg.expanded === true ? 0 : 250;
    conn.desktopPreviewLastSent = 0;
    conn.desktopPreviewFlow.reset(msg.frameAck === true);
    conn.desktopPreviewChannel ??= conn.nextChannelId++;
    const session = liveViewRegistry.watch(conn.desktopPreviewPeer, PRIMARY_DESKTOP_LIVE_ID);
    return { session, channelId: conn.desktopPreviewChannel };
  },
  "browser:desktop-unwatch": async (_msg, conn) => {
    conn.desktopPreviewFlow.reset(false);
    return liveViewRegistry.unwatch(conn.desktopPreviewPeer);
  },
  "browser:watch": async (msg, conn) => {
    conn.browserFrameFlow.reset(msg.frameAck === true);
    const session = liveViewRegistry.watch(conn.browserPeer, msg.sessionId);
    logGlobal("info", "live-view", "live viewer watching", undefined, { sessionId: msg.sessionId, userId: conn.principal?.userId ?? null, requireAck: msg.frameAck === true });
    return { session, channelId: assignBrowserChannel(conn, session.id) };
  },
  "browser:frame-ack": async (msg, conn) => {
    if (conn.desktopPreviewChannel !== null && conn.desktopPreviewChannel === msg.channelId) {
      conn.desktopPreviewFlow.ack(msg.channelId, msg.sequence);
      return { accepted: true };
    }
    const relay = conn.browserFrameRelay;
    if (relay.sentAt && relay.sentAt.channelId === msg.channelId && relay.sentAt.sequence === msg.sequence) {
      const ackMs = Date.now() - relay.sentAt.at;
      relay.lastAckMs = ackMs;
      relay.maxAckMs = Math.max(relay.maxAckMs ?? 0, ackMs);
      relay.acked += 1;
      relay.sentAt = null;
    }
    conn.browserFrameFlow.ack(msg.channelId, msg.sequence);
    if ((relay.lastAckMs ?? 0) >= 500) maybeLogBrowserFrameRelay(conn, "slow-ack");
    return { accepted: true };
  },
  "browser:unwatch": async (_msg, conn) => {
    conn.browserFrameFlow.reset(false);
    return liveViewRegistry.unwatch(conn.browserPeer);
  },
  "browser:takeover": async (msg, conn) => ({ session: liveViewRegistry.takeOver(conn.browserPeer, msg.sessionId) }),
  "browser:return": async (msg, conn) => {
    const session = liveViewRegistry.returnControl(conn.browserPeer, msg.sessionId);
    conn.browserFrameFlow.setPaused(false);
    return { session };
  },
  "browser:input": async (msg, conn) => {
    // Waits (briefly) for the producer's dispatch result — e.g. the desktop
    // helper's hit-test of a tapped element — so the viewer gets it in the
    // rpc reply. Producers that never reply resolve to null.
    const startedAt = performance.now();
    const result = await liveViewRegistry.input(conn.browserPeer, msg.sessionId, msg.input);
    const durationMs = Math.round(performance.now() - startedAt);
    if (durationMs >= 100) {
      logGlobal(durationMs >= 500 ? "warn" : "info", "remote-desktop", "remote input latency", undefined, {
        connId: conn.id, sessionId: msg.sessionId, durationMs,
        kind: msg.input?.kind ?? null, action: msg.input?.action ?? null,
        reliable: msg.input?.reliable === true, directMove: msg.directMove === true,
        result: result ? "reply" : "accepted",
      });
    }
    return result ? { input: result } : { accepted: true };
  },
  "browser:input-result": async (msg, conn) => liveViewRegistry.inputResult(conn.browserPeer, msg.sessionId, msg.token, msg.result),
  "browser:set-display": async (msg, conn) => ({ session: liveViewRegistry.setDisplay(conn.browserPeer, msg.sessionId, msg.displayId) }),
  // Latency probe for the live panel's readout.
  "browser:ping": async (msg) => ({ t: typeof msg.t === "number" ? msg.t : 0 }),
  // WebRTC signaling viewer→producer (offer request, answer, ICE, stop)
  "browser:webrtc": async (msg, conn) => relayViewerVideoSignal(liveViewRegistry, conn.browserPeer, msg.sessionId, msg.data, conn.browserFrameFlow),
  // WebRTC signaling producer→controller (offer, ICE, state)
  "browser:webrtc-relay": async (msg, conn) => liveViewRegistry.webrtcFromProducer(conn.browserPeer, msg.sessionId, parseProducerRemoteVideoSignal(msg.data)),
  "browser:producer-state": async (msg, conn) => ({ session: liveViewRegistry.producerState(conn.browserPeer, msg.sessionId, msg.state) }),
  "browser:close": async (msg, conn) => { liveViewRegistry.close(conn.browserPeer, msg.sessionId); return { closed: true, sessionId: msg.sessionId }; },
  // Lock / wake / remote unlock of this machine (Windows unlock service).
  // The password lives only inside this RPC round-trip: audit logs record the
  // operation type, never the payload.
  "browser:system": async (msg) => ({ result: await remoteAuthorization.systemAction(String(msg.action || ""), {
    sessionId: typeof msg.sessionId === "string" ? msg.sessionId : undefined,
    password: typeof msg.password === "string" ? msg.password : undefined,
  }) }),

  "project:list": async () => ({
    projects: (await projectStore.list()).filter(project => !project.id.startsWith("collaboration-")).map(toWebProject),
  }),

  "project:get": async (msg) => ({
    project: toWebProject(await requireProject(msg.projectId)),
  }),

  "project:create": async (msg) => {
    const canonical = projectPathPolicy.assertDirectory(String(msg.path ?? ""));
    const projects = await projectStore.list();
    for (const existing of projects) {
      try {
        if (projectPathPolicy.assertDirectory(existing.description) === canonical) {
          return { project: toWebProject(existing), existing: true };
        }
      } catch {}
    }
    const now = new Date().toISOString();
    const requestedName = typeof msg.name === "string" ? msg.name.trim() : "";
    const project = await projectStore.create({
      id: randomUUID(),
      name: requestedName || path.basename(canonical) || canonical,
      description: canonical,
      created: now,
      updated: now,
    });
    return { project: toWebProject(project), existing: false };
  },

  "project:rename": async (msg) => {
    await requireProject(msg.projectId);
    const name = typeof msg.name === "string" ? msg.name.trim() : "";
    if (!name) throw Object.assign(new Error("项目名称不能为空"), { code: "PROJECT_NAME_REQUIRED" });
    return { project: toWebProject(await projectStore.update(msg.projectId, { name })) };
  },

  "project:delete": async (msg) => {
    await requireProject(msg.projectId);
    await projectStore.delete(msg.projectId);
    return { deleted: true, projectId: msg.projectId };
  },

  "project:roots": async () => ({
    roots: projectPathPolicy.roots,
    initialPath: projectPickerInitialPath,
  }),

  "project:directories": async (msg) => ({
    path: projectPathPolicy.assertDirectory(String(msg.path ?? "")),
    entries: projectPathPolicy.listDirectories(String(msg.path ?? "")),
  }),

  "project:check": async (msg) => {
    try {
      return { valid: true, path: sessionWorkspacePathPolicy.assertDirectory(String(msg.path ?? "")) };
    } catch (error) {
      return { valid: false, error: error.message, code: error.code };
    }
  },

  "term:kill": async (msg, conn) => {
    const id = msg.id || conn.focusId;
    if (!id) return null;
    const session = requireOwnedTerminal(conn, id);
    session.closed = true;
    try { session.pty.kill(); } catch {}
    consoleStore.updateTab(id, conn.principal.userId, { status: "closed", closedAt: new Date().toISOString(), lastActiveAt: new Date().toISOString() });
    detachTerminal(conn, id);
    // Acknowledge (not fire-and-forget) so a client awaiting this rpc resolves
    // immediately instead of hanging until its 15s timeout.
    return { closed: true };
  },

  "fs:list": async (msg, conn) => ({ entries: await fsList(msg.path, conn.principal.userId) }),
  "fs:read": async (msg, conn) => await fsRead(msg.path, msg.offset ?? 0, msg.length, conn.principal.userId),

  // ── AI Hub：转发到桌面端 App（已登录 WebContentsView 注入）──
  "aihub:status": async () => await aiHubRelayStatus(),
  "aihub:capture": async (msg) => {
    const siteIds = Array.isArray(msg.siteIds) ? msg.siteIds.map((id) => String(id)).filter(Boolean).slice(0, MAX_RELAY_SITES) : [];
    if (siteIds.length === 0) throw Object.assign(new Error("no sites"), { code: "EINVAL" });
    return aiHubRelayCapture(siteIds);
  },
  "aihub:send": async (msg) => {
    const text = String(msg.text ?? "").slice(0, MAX_RELAY_TEXT_LENGTH);
    const siteIds = Array.isArray(msg.siteIds) ? msg.siteIds.map((id) => String(id)).filter(Boolean).slice(0, MAX_RELAY_SITES) : [];
    // 图片：data:image/*;base64 数据 URL，最多 MAX_RELAY_IMAGES 张，单张截断到
    // MAX_RELAY_IMAGE_LENGTH 个 base64 字符（桌面端还会再校验）
    const images = Array.isArray(msg.images)
      ? msg.images
        .filter((item) => typeof item === "string" && item.startsWith("data:image/"))
        .map((item) => item.slice(0, MAX_RELAY_IMAGE_LENGTH))
        .slice(0, MAX_RELAY_IMAGES)
      : [];
    if (!text.trim() && images.length === 0) throw Object.assign(new Error("empty text"), { code: "EINVAL" });
    if (siteIds.length === 0) throw Object.assign(new Error("no sites"), { code: "EINVAL" });
    return aiHubRelayBroadcast(text, siteIds, images);
  },
  "fs:inspect-text": async (msg, conn) => await inspectTextFile(assertAllowed(msg.path, conn.principal.userId)),
  "fs:inspect-text-status": async (msg, conn) => await inspectTextFileStatus(assertAllowed(msg.path, conn.principal.userId)),
  "fs:write-text": async (msg, conn) => await saveTextFile(
    assertAllowed(msg.path, conn.principal.userId),
    msg.content,
    { size: msg.expectedSize, mtime: msg.expectedMtime },
  ),
  "fs:stat": async (msg, conn) => {
    const st = await fsp.stat(assertAllowed(msg.path, conn.principal.userId));
    return { size: st.size, mtime: st.mtimeMs, dir: st.isDirectory() };
  },
  "fs:watch": async (msg, conn) => watchPath(conn, msg.path),
  "fs:unwatch": async (msg, conn) => { await unwatchPath(conn, msg.path); return null; },

  "fs:preview-open": async (msg, conn) => {
    const input = typeof msg.path === "string" && msg.path.startsWith("~/")
      ? path.resolve(os.homedir(), msg.path.slice(2))
      : msg.path;
    const abs = assertAllowed(input, conn.principal.userId);
    const st = await fsp.stat(abs);
    if (!st.isFile()) throw Object.assign(new Error("not a regular file"), { code: "EISDIR" });
    const ticketId = previewTickets.issue(abs, conn.principal.userId, conn.principal.transport === "native" ? conn.principal.deviceId : undefined);
    return {
      ticketId,
      url: `/api/web-console/file-preview/${ticketId}`,
      size: st.size,
      mtime: st.mtimeMs,
      mime: mimeFor(abs),
      fileName: path.basename(abs),
    };
  },
  "fs:preview-close": async (msg, conn) => ({
    revoked: previewTickets.revoke(String(msg.ticketId ?? ""), conn.principal.userId),
  }),

  "fs:download": async (msg, conn) => {
    // small-file download convenience (≤1 MiB) as base64 data URL payload
    const result = await fsRead(msg.path, 0, 1024 * 1024, conn.principal.userId);
    return result;
  },

  "fs:dataurl": async (msg, conn) => {
    // rich media (image/video/audio/pdf): whole file as a data URL for
    // native browser rendering. Cap at 16 MiB — bigger videos won't fit
    // a WS frame comfortably.
    const abs = assertAllowed(msg.path, conn.principal.userId);
    const st = await fsp.stat(abs);
    if (!st.isFile()) throw Object.assign(new Error("not a regular file"), { code: "EISDIR" });
    if (st.size > 16 * 1024 * 1024) {
      throw Object.assign(new Error(`file too large for inline preview (${(st.size / 1048576).toFixed(1)} MiB)`), { code: "ETOOLARGE" });
    }
    const buf = await fsp.readFile(abs);
    return {
      mime: mimeFor(msg.path),
      data: buf.toString("base64"),
      size: st.size,
      mtime: st.mtimeMs,
    };
  },
};

let reqSeq = 0;

async function handleMessage(conn, raw) {
  let msg;
  try {
    msg = JSON.parse(raw.toString("utf8"));
  } catch {
    return conn.sendJson({ type: "error", error: "bad json frame" });
  }
  if (!msg || typeof msg.type !== "string") {
    return conn.sendJson({ type: "error", error: "missing type" });
  }
  const handler = Object.hasOwn(requestHandlers, msg.type) ? requestHandlers[msg.type] : null;
  if (!handler) {
    return conn.sendJson({ type: "error", error: `unknown type: ${msg.type}` });
  }
  const sensitive = /^(?:term:(?:start|input|close|kill|focus|request-write|set-cwd)|fs:|file:|browser:(?:input|takeover|system)|aihub:|project:(?:create|rename|delete))/.test(msg.type);
  try {
    if (sensitive) pairingGateway.auditOperation(conn.principal, `ws.${msg.type}`, "started");
    const result = await handler(msg, conn);
    if (sensitive) pairingGateway.auditOperation(conn.principal, `ws.${msg.type}`, "success");
    if (result === null) return; // fire-and-forget commands
    // NOTE: correlation id must win — spread result FIRST so a business
    // payload field named `id` can never clobber the request's numeric id.
    conn.sendJson({ ...(result ?? {}), type: `${msg.type}:result`, id: msg._req ?? ++reqSeq });
  } catch (err) {
    if (sensitive) pairingGateway.auditOperation(conn.principal, `ws.${msg.type}`, "failed");
    conn.sendJson({
      type: "error",
      id: msg._req,
      error: err.message,
      code: err.code,
      inReplyTo: `${msg.type}:result`,
    });
  }
}

// ── wire Next.js + WS onto one HTTP server ──────────────────────────────────
const memoryHome = process.env.AGENTROAM_DATA_DIR || serverBaseDir;
const engineManagedByEnvironment = Boolean(process.env.AGENTROAM_MEMORY_ENGINE?.trim());
const autoRecallManagedByEnvironment = process.env.AGENTROAM_MEMORY_AUTO_RECALL !== undefined;
const autoExtractManagedByEnvironment = process.env.AGENTROAM_MEMORY_AUTO_EXTRACT !== undefined;
const extractionProfileManagedByEnvironment = Boolean(process.env.AGENTROAM_OPENVIKING_VLM_URL?.trim() || process.env.AGENTROAM_OPENVIKING_VLM_MODEL?.trim());
let extractionProfileId = null;
let extractionModelPath = "";
let extractionBridge;
let wikiRetrievalBridge;
let wikiRetrieval;
let embeddingModelPath = "";
let localEmbedding;
const embeddingManagedByEnvironment = Boolean(process.env.AGENTROAM_OPENVIKING_EMBEDDING_URL
  || process.env.AGENTROAM_OPENVIKING_EMBEDDING_MODEL_PATH);
const wikiRetrievalAvailable = { expansion: false, rerank: false };
const openVikingRootManagedByEnvironment = process.env.AGENTROAM_OPENVIKING_ROOT !== undefined;
const wikiPathsManagedByEnvironment = ["AGENTROAM_WIKI_VAULT", "AGENTROAM_WIKI_PROJECT_ROOT", "AGENTROAM_WIKI_PATH_PREFIX"]
  .some(key => process.env[key] !== undefined);
const componentsDir = await memoryComponentsDirectory(memoryHome);
try {
  const settings = JSON.parse(await fsp.readFile(path.join(memoryHome, "memory-engine.json"), "utf8"));
  wikiRetrieval = settings.wikiRetrieval;
  embeddingModelPath = typeof settings.embeddingModelPath === "string" ? settings.embeddingModelPath.trim() : "";
  if (!engineManagedByEnvironment && ["openviking", "wiki", "keyword"].includes(settings.engine)) {
    process.env.AGENTROAM_MEMORY_ENGINE = settings.engine;
  }
  for (const [field, key] of Object.entries({
    openVikingRoot: "AGENTROAM_OPENVIKING_ROOT", openVikingUrl: "AGENTROAM_OPENVIKING_URL", wikiUrl: "AGENTROAM_WIKI_URL", wikiVault: "AGENTROAM_WIKI_VAULT",
    wikiProjectRoot: "AGENTROAM_WIKI_PROJECT_ROOT", wikiPathPrefix: "AGENTROAM_WIKI_PATH_PREFIX",
    embeddingUrl: "AGENTROAM_OPENVIKING_EMBEDDING_URL", embeddingModel: "AGENTROAM_OPENVIKING_EMBEDDING_MODEL",
  })) if (typeof settings[field] === "string") process.env[key] ??= settings[field];
  if (typeof settings.autoRecall === "boolean") {
    process.env.AGENTROAM_MEMORY_AUTO_RECALL ??= settings.autoRecall ? "1" : "0";
  }
  if (typeof settings.autoExtract === "boolean") {
    process.env.AGENTROAM_MEMORY_AUTO_EXTRACT ??= settings.autoExtract ? "1" : "0";
  }
  if (!extractionProfileManagedByEnvironment && typeof settings.extractionModelPath === "string" && settings.extractionModelPath) {
    extractionModelPath = settings.extractionModelPath;
    const localModel = await inspectLocalMemoryModel(extractionModelPath, componentsDir);
    extractionBridge = await startMemoryCompletionBridge("local-gguf", localMemoryCompletion(localModel));
  } else if (!extractionProfileManagedByEnvironment && typeof settings.extractionProfileId === "string") {
    extractionProfileId = settings.extractionProfileId;
    const model = readMemoryExtractionProfiles(serverBaseDir).find(profile => profile.id === extractionProfileId);
    if (model?.provider === "anthropic" || model?.provider === "aihub") {
      extractionBridge = await startMemoryCompletionBridge(model.modelId, await providerMemoryCompletion(model));
    } else if (model) {
      process.env.AGENTROAM_OPENVIKING_VLM_URL ??= model.baseUrl;
      process.env.AGENTROAM_OPENVIKING_VLM_MODEL ??= model.modelId;
      process.env.AGENTROAM_OPENVIKING_VLM_KEY ??= model.apiKey;
    } else globalLogger.warn("The configured memory extraction profile has no compatible endpoint");
  } else {
    if (typeof settings.extractionUrl === "string") process.env.AGENTROAM_OPENVIKING_VLM_URL ??= settings.extractionUrl;
    if (typeof settings.extractionModel === "string") process.env.AGENTROAM_OPENVIKING_VLM_MODEL ??= settings.extractionModel;
  }
} catch (error) {
  if (extractionProfileId || extractionModelPath) globalLogger.warn("The selected memory extraction model could not be initialized");
}
if (extractionBridge) {
  process.env.AGENTROAM_OPENVIKING_VLM_URL = extractionBridge.url;
  process.env.AGENTROAM_OPENVIKING_VLM_MODEL = extractionBridge.model;
  process.env.AGENTROAM_OPENVIKING_VLM_KEY = extractionBridge.token;
}
if (process.env.AGENTROAM_MEMORY_ENGINE === "wiki" && embeddingModelPath
  && !embeddingManagedByEnvironment && !process.env.AGENTROAM_OPENVIKING_EMBEDDING_URL && !process.env.AGENTROAM_WIKI_URL) {
  try { localEmbedding = await inspectLocalMemoryModel(embeddingModelPath, componentsDir, "embedding"); }
  catch { globalLogger.warn("The selected Wiki embedding model is unavailable"); }
}
const memoryRuntime = await startMemoryRuntime({
  localEmbedding,
  baseDir: serverBaseDir,
  componentsDir,
  warn: message => globalLogger.warn(message),
});
if (process.env.AGENTROAM_MEMORY_ENGINE === "wiki" && wikiRetrieval) {
  const configure = (value, purpose, factory) => typeof value === "string" && value.trim()
    ? inspectLocalMemoryModel(value, componentsDir, purpose).then(factory).catch(() => {
      globalLogger.warn("A selected Wiki retrieval model could not be initialized", { purpose });
    }) : undefined;
  const [expand, rank] = await Promise.all([
    configure(wikiRetrieval.queryExpansionModelPath, "generate", localWikiQueryExpansion),
    configure(wikiRetrieval.rerankModelPath, "rerank", localWikiReranking),
  ]);
  if (expand || rank) {
    wikiRetrievalBridge = await startMemoryCompletionBridge("wiki-retrieval", undefined, { expand, rank });
    process.env.AGENTROAM_WIKI_RETRIEVAL_URL = wikiRetrievalBridge.url;
    process.env.AGENTROAM_WIKI_RETRIEVAL_KEY = wikiRetrievalBridge.token;
    process.env.AGENTROAM_WIKI_EXPANSION_ENABLED = expand ? "1" : "0";
    process.env.AGENTROAM_WIKI_RERANKING_ENABLED = rank ? "1" : "0";
    wikiRetrievalAvailable.expansion = Boolean(expand);
    wikiRetrievalAvailable.rerank = Boolean(rank);
  }
}
const availableEngines = ["keyword", ...(await Promise.all(["openviking", "wiki"].map(async engine => {
  if (memoryRuntime.statuses[engine] !== "unavailable") return engine;
  const bundled = await fsp.stat(path.join(componentsDir, engine, "component.json")).catch(() => null);
  return bundled?.isFile() ? engine : null;
}))).filter(Boolean)];
// Native tool processes and a detached broker use the gateway's current engine across restarts.
const { memoryRuntimeKeys, memoryExtractionAvailable } = await import("@agent/memory-providers");
const memoryConnectionDir = path.join(serverBaseDir, ".agent-data", "memory");
await fsp.mkdir(memoryConnectionDir, { recursive: true, mode: 0o700 });
const memoryConnectionTmp = path.join(memoryConnectionDir, `connection.${process.pid}.tmp`);
await fsp.writeFile(memoryConnectionTmp, JSON.stringify({
  schema: 1, env: Object.fromEntries(memoryRuntimeKeys.map(key => [key, process.env[key]])),
  engineSettings: {
    activeEngine: process.env.AGENTROAM_MEMORY_ENGINE,
    wikiPaths: {
      wikiVault: process.env.AGENTROAM_WIKI_VAULT || "",
    },
    wikiRetrieval,
    wikiRetrievalAvailable,
    embeddingModelPath: localEmbedding?.path || "",
    embeddingModelName: memoryRuntime.embeddingModelName ?? "",
    embeddingModelLocked: embeddingManagedByEnvironment || Boolean(process.env.AGENTROAM_OPENVIKING_EMBEDDING_URL)
      || memoryRuntime.statuses.wiki === "external",
    openVikingRoot: process.env.AGENTROAM_OPENVIKING_ROOT || "",
    openVikingRootLocked: openVikingRootManagedByEnvironment || memoryRuntime.statuses.openviking === "external",
    legacyWikiBinding: Boolean(process.env.AGENTROAM_WIKI_PROJECT_ROOT && process.env.AGENTROAM_WIKI_PATH_PREFIX),
    wikiPathsLocked: wikiPathsManagedByEnvironment || memoryRuntime.statuses.wiki === "external",
    autoRecall: process.env.AGENTROAM_MEMORY_AUTO_RECALL !== "0",
    autoExtract: process.env.AGENTROAM_MEMORY_AUTO_EXTRACT === "1"
      || (process.env.AGENTROAM_MEMORY_AUTO_EXTRACT === undefined && memoryExtractionAvailable(process.env)),
    autoRecallLocked: autoRecallManagedByEnvironment,
    autoExtractLocked: autoExtractManagedByEnvironment,
    autoExtractionEnabled: memoryExtractionAvailable(process.env),
    extractionModelConfigured: Boolean(process.env.AGENTROAM_OPENVIKING_VLM_URL && process.env.AGENTROAM_OPENVIKING_VLM_MODEL),
    extractionProfileId,
    extractionModelPath,
    extractionProfileLocked: extractionProfileManagedByEnvironment,
    activeAvailable: process.env.AGENTROAM_MEMORY_ENGINE === "keyword"
      || ["bundled", "external"].includes(memoryRuntime.statuses[process.env.AGENTROAM_MEMORY_ENGINE]),
    managedByEnvironment: engineManagedByEnvironment,
    restartSupported: Boolean(process.connected && process.env.AGENTROAM_GATEWAY_SUPERVISED === "1"),
    availableEngines,
  },
}), { mode: 0o600 });
await fsp.rename(memoryConnectionTmp, path.join(memoryConnectionDir, "connection.json"));
globalLogger.info("memory engines initialized", memoryRuntime.statuses);
const app = next({ dev, dir });
const handle = app.getRequestHandler();

await app.prepare();

const packagedRuntimeVersion = process.env.AGENTROAM_CLI_PATH && process.env.AGENTROAM_VERSION?.trim();
if (packagedRuntimeVersion) {
  const { resolveNativeRuntimeDirectory, startDetachedNativeRuntimeHost } = await import("@agent/native-runtime");
  await startDetachedNativeRuntimeHost({
    directory: resolveNativeRuntimeDirectory(),
    codexExecutable: process.env.AGENT_CODEX_BIN || "codex",
    opencodeExecutable: process.env.AGENT_OPENCODE_BIN || "opencode",
    packageVersion: packagedRuntimeVersion,
  });
}

// ── static hosting for the web shell (@agent/webapp build) at /app ─────────
// Built by `bun run --cwd packages/webapp build`; override the artifact dir
// with AGENT_WEB_APP_DIST when staging for the CLI/tunnel runtime.
// Resolution order: env override → staged CLI runtime layout → repo workspace.
const webAppDistCandidates = [
  process.env.AGENT_WEB_APP_DIST?.trim(),
  path.join(dir, "webapp", "dist"),
  path.join(dir, "..", "webapp", "dist"),
].filter(Boolean).map((candidate) => path.resolve(candidate));
const webAppDist = webAppDistCandidates.find((candidate) => fsSync.existsSync(candidate))
  ?? webAppDistCandidates[webAppDistCandidates.length - 1];

// Build id = entry chunk filename; clients compare against their own script
// URL and force-reload themselves when a newer build has been deployed.
let webAppBuildId = "";
function refreshWebAppBuildId() {
  try {
    const html = fsSync.readFileSync(path.join(webAppDist, "index.html"), "utf8");
    const match = html.match(/assets\/(index-[^"']+\.js)/);
    if (match) {
      webAppBuildId = match[1];
      globalThis.__webAppBuildId = webAppBuildId;
    }
  } catch { /* keep previous */ }
}
refreshWebAppBuildId();
setInterval(refreshWebAppBuildId, 30000);

const WEB_APP_MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

async function serveWebApp(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (url.pathname === "/" && ["GET", "HEAD"].includes(req.method)) {
    res.writeHead(302, { location: "/web" + url.search, "cache-control": "no-store" }).end();
    return true;
  }
  if (url.pathname !== "/app" && !url.pathname.startsWith("/app/")) return false;
  const remoteAddr = req.socket.remoteAddress;
  // The build uses relative asset URLs — redirect to the trailing-slash form
  // so ./assets/... resolves under /app/ instead of the site root.
  if (url.pathname === "/app") {
    console.log(`[web-app] ${remoteAddr} → /app (redirect)`);
    res.writeHead(301, { location: "/app/" + url.search }).end();
    return true;
  }
  const relative = url.pathname.replace(/^\/app\/?/, "") || "index.html";
  if (relative === "index.html") console.log(`[web-app] ${remoteAddr} → /app/ shell`);
  let filePath = path.resolve(webAppDist, relative);
  if (filePath !== webAppDist && !filePath.startsWith(webAppDist + path.sep)) {
    res.writeHead(403).end();
    return true;
  }
  try {
    const stats = await fsp.stat(filePath);
    if (stats.isDirectory()) filePath = path.join(filePath, "index.html");
  } catch {
    // Unknown extension-less path → shell (deep links); missing assets → 404.
    if (!path.extname(relative)) filePath = path.join(webAppDist, "index.html");
    else {
      res.writeHead(404).end("Not found");
      return true;
    }
  }
  try {
    let data = await fsp.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      "content-type": WEB_APP_MIME[ext] || "application/octet-stream",
      // HTML selects each build's hashes; unchanged assets can be reused on reopen.
      "cache-control": webAppCacheControl(relative),
    };
    // Compress the big text assets — remote links (tailscale relay, tunnels)
    // are the slow path for phones.
    const compressible = [".js", ".mjs", ".css", ".html", ".json", ".svg", ".map"].includes(ext)
      && String(req.headers["accept-encoding"] || "").includes("gzip")
      && data.length > 1024;
    if (compressible) {
      data = zlib.gzipSync(data);
      headers["content-encoding"] = "gzip";
    }
    res.writeHead(200, headers);
    res.end(data);
  } catch {
    res.writeHead(404).end("Not found");
  }
  return true;
}

// HTML deliverables run with a unique opaque origin (CSP `sandbox`, no
// allow-same-origin): scripts execute, but the page can never touch the
// console origin's storage, cookies or same-origin APIs — even when the
// ticket URL is opened as a top-level browser tab.
const HTML_PREVIEW_CSP = "sandbox allow-scripts allow-popups allow-forms allow-modals";
async function serveTicketedFilePreview(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const prefix = "/api/web-console/file-preview/";
  if (!url.pathname.startsWith(prefix)) return false;
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" }).end();
    return true;
  }
  const [ticketId, ...relativeSegments] = url.pathname.slice(prefix.length).split("/");
  const ticket = ticketId ? previewTickets.resolve(ticketId) : null;
  if (!ticket) {
    res.writeHead(404, { "cache-control": "private, no-store" }).end("Not found");
    return true;
  }
  res.setHeader("referrer-policy", "no-referrer");
  try {
    const primary = assertAllowed(ticket.path, ticket.userId);
    let target = primary;
    let extraHeaders = {};
    if (relativeSegments.length > 0) {
      // Sub-path → a relative resource (css/js/img/…) referenced by the
      // previewed HTML, resolved against the deliverable's own directory.
      const relative = relativeSegments.map(decodeURIComponent).join("/");
      target = assertAllowed(resolvePreviewResourcePath({ ...ticket, path: primary }, relative), ticket.userId);
      // assertAllowed canonicalizes symlinks; recheck the capability boundary.
      if (ticket.nativeDeviceId) resolvePreviewResourcePath({ ...ticket, path: primary }, target);
    }
    if (target === primary && url.searchParams.get("download") === "1") {
      const name = encodeURIComponent(path.basename(primary)).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16)}`);
      await servePreviewFile(req, res, primary, "application/octet-stream", {
        "content-disposition": `attachment; filename*=UTF-8''${name}`,
      });
      return true;
    }
    if (relativeSegments.length > 0 && target === primary && isMarkdownPreviewPath(primary)) {
      await serveMarkdownPreview(req, res, primary);
      return true;
    }
    if (mimeFor(target).startsWith("text/html")) {
      extraHeaders = { "content-security-policy": HTML_PREVIEW_CSP };
    } else if (mimeFor(target) === "image/svg+xml") {
      extraHeaders = { "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:" };
    }
    await servePreviewFile(req, res, target, mimeFor(target), extraHeaders);
  } catch (error) {
    if (!res.headersSent) {
      const status = error?.code === "EACCES" || error?.code === "EPATH_NOT_ALLOWED" ? 403 : 404;
      res.writeHead(status, { "cache-control": "private, no-store" }).end("Not found");
    } else {
      res.destroy(error);
    }
  }
  return true;
}

const desktopDiscovery = createDesktopDiscovery({ dataDir: serverBaseDir });
const tunnelControl = createTunnelControlGateway({ desktop: desktopDiscovery });
const cloudNodeDataDir = process.env.AGENTROAM_DATA_DIR?.trim() || path.dirname(serverBaseDir);
const pairingGateway = createDevicePairingGateway({ dataDir: serverBaseDir, desktop: desktopDiscovery, owner: anonymousWebStore.getOrCreatePrincipal(), consoleStore,
  verifyCloudBrowser: createCloudBrowserAccess(cloudNodeDataDir),
  accountConsoleOrigin: async ({ accountId, nodeId }) => {
    const account = await readCloudNodeAccount(cloudNodeDataDir);
    return account?.accountId === accountId && account.nodeId === nodeId ? account.serverUrl : null;
  },
  testNoPairing: process.argv.includes("--test-no-pairing"), resolveNativePreviewDevice: pathname => previewTickets.resolve(pathname.split("/")[4])?.nativeDeviceId ?? null });
const cloudMode = ["1", "true", "yes"].includes(String(process.env.AGENTROAM_CLOUD_MODE || "").toLowerCase());
const workspaceAccount = process.env.AGENTROAM_CLOUD_WORKSPACE_ACCOUNT;
const workspaceKey = process.env.AGENTROAM_CLOUD_WORKSPACE_KEY;
const workspaceSocket = process.env.AGENTROAM_CLOUD_DEVICE_SOCKET;
if ((workspaceAccount || workspaceKey || workspaceSocket) && !(cloudMode && workspaceAccount && workspaceKey && workspaceSocket)) {
  throw new Error("Incomplete cloud workspace configuration");
}
const workspaceIdentity = workspaceAccount ? cloudWorkspaceIdentity(workspaceAccount, workspaceKey) : null;
if (workspaceIdentity) {
  const store = new SQLiteAuthStore(serverBaseDir);
  if (!store.findUserById(workspaceAccount)) {
    const createdAt = new Date().toISOString();
    store.createUser({
      id: workspaceAccount, usernameNormalized: "workspace-owner", usernameDisplay: "Workspace owner",
      isAdmin: false, passwordHash: randomBytes(32), passwordSalt: randomBytes(16),
      passwordVersion: 1, createdAt, passwordChangedAt: createdAt,
    });
  }
}
const workspaceImage = process.env.AGENTROAM_CLOUD_WORKSPACE_IMAGE?.trim();
if (workspaceImage && (!cloudMode || workspaceIdentity)) throw new Error("Workspaces require an account gateway");
const cloudInternalToken = cloudMode ? randomBytes(32).toString("base64url") : "";
if (cloudInternalToken) process.env.AGENT_CLOUD_INTERNAL_TOKEN = cloudInternalToken;
const cloudAuthService = cloudMode && !workspaceIdentity ? new WebAuthService(new SQLiteAuthStore(serverBaseDir)) : null;
const cloudNodeDirectory = cloudAuthService ? createCloudNodeDirectory(serverBaseDir) : null;
const cloudWorkspaces = workspaceImage ? createCloudWorkspaces({
  dataDir: serverBaseDir, image: workspaceImage, auth: cloudAuthService, directory: cloudNodeDirectory,
  limit: Number(process.env.AGENTROAM_CLOUD_MAX_WORKSPACES || 12),
}) : null;
const cloudAuthGateway = cloudAuthService ? createCloudAuthGateway({
  service: cloudAuthService,
  consoleStore,
  internalToken: cloudInternalToken,
  authenticateDesktop: desktopDiscovery.authenticate,
  nodeDirectory: cloudNodeDirectory,
  canAccessWorkspace: userId => {
    if (cloudWorkspaces) return true;
    const owner = getDatabase(serverBaseDir).db.prepare(
      "SELECT id FROM users WHERE is_admin=1 AND id <> 'local-web' AND username_normalized <> 'local' ORDER BY created_at, id LIMIT 1"
    ).get();
    return owner?.id === userId;
  },
}) : null;
const cloudNodeHeartbeat = cloudMode ? null : createCloudNodeHeartbeat({
  dataDir: cloudNodeDataDir,
  loadCatalog: async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/cloud-node/action`, {
      headers: desktopDiscovery.headers(),
      signal: AbortSignal.timeout(8_000),
    });
    return response.ok ? response.json() : null;
  },
});
cloudNodeHeartbeat?.start();
if (cloudMode) console.info("[CLOUD MODE] Account authentication and cloud device registration are enabled.");
// Mesh（设备组网）：控制面地址/API key 只从环境读取；未配置时网关全部返回 503/未配置状态。
const meshRuntime = createMeshRuntimeBridge();
const meshGateway = createMeshGateway({
  dataDir: serverBaseDir, serviceId: desktopDiscovery.serviceId, runtime: meshRuntime, authenticateDesktop: desktopDiscovery.authenticate,
  audit: (action, actor, outcome) => { try { pairingGateway.store.audit(action, actor, null, outcome); } catch { console.error("mesh audit write failed"); } },
});
if (process.argv.includes("--test-no-pairing")) console.warn("[TEST MODE] 配对已跳过：能访问此端口的用户可直接操作。仅用于受控测试，移除 --test-no-pairing 后恢复认证。");
// Child runtimes may publish live frames only using this process's local credential.
process.env.AGENTROAM_SERVICE_ID = desktopDiscovery.serviceId;
process.env.AGENTROAM_LOCAL_SERVICE_TOKEN = desktopDiscovery.headers()["x-agentroam-desktop-token"];
const desktopOwnerId = anonymousWebStore.getOrCreatePrincipal().userId;
const remoteAuthorization = new RemoteAuthorization({ registry: liveViewRegistry, userId: desktopOwnerId, dataDir: serverBaseDir, desktopControl });
await remoteAuthorization.initialize();
let serviceReady = false;
const server = createServer((req, res) => {
  if (!serviceReady) { res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "Service starting" })); return; }
  if (workspaceIdentity) {
    const localService = desktopDiscovery.authenticate(req);
    const identity = workspaceIdentity(req);
    if (!identity && !localService) { res.writeHead(401).end(); return; }
    if (isCloudWorkspaceProbe(req)) { res.writeHead(204).end(); return; }
    if (identity || localService) {
      if (!identity) req.headers["x-agentroam-user-id"] = workspaceAccount;
      if (!identity) req.headers["x-agentroam-device-id"] = "workspace-local-service";
      req.headers["x-agentroam-cloud-gateway"] = cloudInternalToken;
      req.headers["x-agentroam-auth-kind"] = "account";
      delete req.headers["x-agentroam-workspace-proxy"];
    }
    if (/^\/api\/cloud-(?:auth|devices)(?:[/?]|$)/.test(req.url || "")) { res.writeHead(404).end(); return; }
    void serveTicketedFilePreview(req, res)
      .then(handled => handled || serveWebApp(req, res))
      .then(handled => { if (!handled) return handle(req, res); }).catch(error => {
      globalLogger.error("cloud workspace request failed", error, { method: req.method });
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end();
    });
    return;
  }
  if (desktopDiscovery.handle(req, res)) return;
  if (tunnelControl.handle(req, res)) return;
  // A dedicated loopback-only credential is validated by the scoped RPC route.
  // It grants no access to the device-pairing or ordinary desktop API surface.
  if (req.url?.split("?")[0] === "/api/internal/todo-mcp") {
    if (req.method !== "POST" || req.headers.origin || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) { res.writeHead(403).end(); return; }
    handle(req, res); return;
  }
  if (!cloudMode && (req.method === "POST" && req.url === "/api/cloud-node/action"
      || req.method === "GET" && req.url === "/cloud-console")) {
    handle(req, res);
    return;
  }
  if (cloudAuthGateway) {
    void cloudAuthGateway.handle(req, res)
      .then(handled => {
        if (handled || !cloudWorkspaces) return handled;
        const pathname = new URL(req.url, "http://localhost").pathname;
        if (/^\/api\/cloud-devices(?:\/|$)/.test(pathname)) return false;
        if (req.headers["x-agentroam-auth-kind"] !== "account") {
          res.writeHead(404).end();
          return true;
        }
        if (/^\/api\/(?:desktop|internal|cloud-auth|cloud-node)(?:\/|$)/.test(pathname)) {
          res.writeHead(404).end();
          return true;
        }
        if (req.url?.startsWith("//") || req.url?.includes("\\")) { res.writeHead(400).end(); return true; }
        if (/^(?:\/$|\/web$|\/app(?:\/|$)|\/_next\/static\/|\/pwa\/|\/manifest\.webmanifest$|\/favicon\.ico$)/.test(pathname)) return false;
        return cloudWorkspaces.proxy(req, res).then(() => true);
      })
      .then((handled) => handled || meshGateway.handle(req, res))
      .then((handled) => handled || remoteAuthorization.handle(req, res))
      .then((handled) => handled || serveTicketedFilePreview(req, res))
      .then((handled) => handled || serveWebApp(req, res))
      .then((handled) => { if (!handled) handle(req, res); })
      .catch((error) => {
        globalLogger.error("cloud http request handler failed", error, { url: req.url, method: req.method });
        if (!res.headersSent) res.writeHead(500).end("Internal server error");
        else res.destroy(error);
      });
    return;
  }
  void pairingGateway.handle(req, res)
    .then((handled) => handled || meshGateway.handle(req, res))
    .then((handled) => handled || remoteAuthorization.handle(req, res))
    .then((handled) => handled || serveTicketedFilePreview(req, res))
    .then((handled) => handled || serveWebApp(req, res))
    .then((handled) => { if (!handled) handle(req, res); })
    .catch((error) => {
      globalLogger.error("http request handler failed", error, { url: req.url, method: req.method });
      if (!res.headersSent) res.writeHead(500).end("Internal server error");
      else res.destroy(error);
    });
});
server.once("close", () => tunnelControl.close());
server.once("close", desktopControl.subscribe((desktopActivity) => {
  for (const conn of connections) {
    if (conn.principal.userId === desktopOwnerId) conn.sendJson({ type: "browser:desktop-activity", desktopActivity });
  }
}));
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
const voiceAsrGateway = createVoiceAsrGateway({ pairing: cloudAuthGateway || pairingGateway, serviceUrl: process.env.VOICE_SERVICE_URL || `http://127.0.0.1:${process.env.VOICE_SERVICE_PORT || "17863"}`, token: process.env.VOICE_SERVICE_TOKEN || null });

server.on("upgrade", (req, socket, head) => {
  if (!workspaceIdentity && voiceAsrGateway.handleUpgrade(req, socket, head)) return;
  const url = new URL(req.url, `http://${req.headers.host}`);
  const authGateway = cloudAuthGateway || pairingGateway;
  const principal = url.pathname === "/ws" ? (workspaceIdentity ? workspaceIdentity(req) : authGateway.authenticateUpgrade(req)) : null;
  if (!principal) { socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); socket.destroy(); return; }
  if (cloudWorkspaces) {
    void cloudWorkspaces.proxySocket(req, socket, head, principal, wss, (ws, owner) => {
      if (cloudAuthGateway.active(owner)) cloudAuthGateway.track(ws, owner);
      else ws.terminate();
    });
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (!workspaceIdentity) authGateway.track(ws, principal);
    wss.emit("connection", ws, req, principal);
  });
});

wss.on("connection", (ws, _req, principal) => {
  const conn = makeConn(ws);
  conn.principal = principal;
  conn.browserPeer = {
    id: conn.id,
    userId: principal.userId,
    send: (event) => {
      if (event.type === "browser:state" && (!event.session?.isController || event.session.state !== "user-controlled")
        || event.type === "browser:webrtc" && ["connecting", "failed", "closed", "disconnected"].includes(event.data?.state)) {
        conn.browserFrameFlow.setPaused(false);
      }
      if (event.type === "browser:frame" && event.data instanceof Uint8Array) {
        conn.sendBrowserFrame(event.sessionId, event.sequence, event.data);
      } else if (shouldDropRemoteAudioEvent(event, ws.bufferedAmount)) {
        return;
      } else {
        conn.sendJson(event);
      }
    },
    producerSessionIds: new Set(),
    watchedSessionId: null,
  };
  liveViewRegistry.connect(conn.browserPeer);
  conn.desktopPreviewPeer = {
    id: `${conn.id}:desktop-preview`,
    userId: principal.userId,
    send: (event) => {
      if (event.type !== "browser:frame" || !(event.data instanceof Uint8Array) || ws.readyState !== ws.OPEN) return;
      const now = Date.now();
      if (now - conn.desktopPreviewLastSent < conn.desktopPreviewInterval) return;
      conn.desktopPreviewLastSent = now;
      conn.desktopPreviewFlow.offer({ channelId: conn.desktopPreviewChannel, sequence: event.sequence, bytes: event.data });
    },
    producerSessionIds: new Set(),
    watchedSessionId: null,
  };
  liveViewRegistry.connect(conn.desktopPreviewPeer);
  connections.add(conn);
  conn.sendJson({ type: "connection:hello", userId: principal.userId, deviceId: principal.deviceId });

  ws.on("message", (data, isBinary) => {
    if (!workspaceIdentity && !(cloudAuthGateway || pairingGateway).active(principal)) { ws.close(4003, "device authorization expired"); return; }
    if (isBinary) {
      const frame = Buffer.from(data);
      const livePacket = readLiveFramePacket(frame);
      if (livePacket && livePacket.type === LIVE_FRAME_PACKET_TYPE.producerFrame) {
        const browserSessionId = conn.browserChannelToSession.get(livePacket.channelId);
        if (!browserSessionId) return;
        recordLiveFrameIntake(browserSessionId, livePacket.sequence, livePacket.payload.byteLength);
        try {
          liveViewRegistry.updateFrame(conn.browserPeer, {
            sessionId: browserSessionId,
            sequence: livePacket.sequence,
            data: livePacket.payload,
          });
        } catch (error) {
          conn.sendJson({ type: "browser:frame-rejected", sessionId: browserSessionId, error: error.message, code: error.code });
        }
        return;
      }
      if (frame.byteLength < 6 || frame[0] !== 1 || frame[1] !== 1) return;
      const terminalId = conn.channelToTerminal.get(frame.readUInt32BE(2));
      if (!terminalId) return;
      // Input frames race the terminal's own close (in-flight keystrokes while
      // the tab tears down) — drop them silently instead of throwing.
      const session = terminals.get(terminalId);
      if (!session || session.exited || session.userId !== conn.principal?.userId) return;
      try {
        if (session.inputOwner && session.inputOwner !== conn.id) { pairingGateway.auditOperation(conn.principal, "ws.term:input", "denied"); return; }
        pairingGateway.auditOperation(conn.principal, "ws.term:input", "started");
      } catch { ws.close(1011, "Security audit unavailable"); return; }
      session.inputOwner = conn.id;
      session.pty.write(frame.subarray(6).toString("utf8"));
      return;
    }
    handleMessage(conn, data).catch((err) => {
      globalLogger.error("ws message handler failed", err, { connId: conn.id, userId: conn.principal?.userId ?? null });
      conn.sendJson({ type: "error", error: err.message });
    });
  });

  // Mobile browsers suspend pages and leave the socket half-open without a
  // close frame: the peer lingers as a zombie controller/watcher until the TCP
  // stack gives up. Browsers answer protocol pings while alive, so terminate
  // after two missed rounds to release the controller identity promptly.
  let wsAlive = true;
  ws.on("pong", () => { wsAlive = true; });
  const wsHeartbeat = setInterval(() => {
    if (!wsAlive) { ws.terminate(); return; }
    wsAlive = false;
    try { ws.ping(); } catch { ws.terminate(); }
  }, 30_000);
  ws.once("close", () => clearInterval(wsHeartbeat));

  ws.on("close", () => {
    conn.browserFrameFlow.reset(false);
    conn.desktopPreviewFlow.reset(false);
    liveViewRegistry.disconnect(conn.desktopPreviewPeer);
    const relay = conn.browserFrameRelay;
    if (relay.offered > 0) {
      logGlobal("info", "live-view", "live relay closed for viewer", undefined, {
        connId: conn.id, userId: conn.principal?.userId ?? null,
        offered: relay.offered, sent: relay.sent, dropped: relay.dropped, paused: relay.paused, acked: relay.acked,
        bytes: relay.bytes, lastAckMs: relay.lastAckMs, maxAckMs: relay.maxAckMs,
        unackedOnClose: relay.sentAt ? 1 : 0,
      });
    }
    // Close an established peer-to-peer media path as well as the relay socket.
    // Signaling must be sent before disconnect releases the controller identity.
    if (conn.browserPeer.watchedSessionId) {
      try { liveViewRegistry.webrtcFromViewer(conn.browserPeer, conn.browserPeer.watchedSessionId, { kind: "stop" }); } catch { /* read-only viewer */ }
    }
    liveViewRegistry.disconnect(conn.browserPeer);
    connections.delete(conn);
    for (const id of [...conn.attachedTo]) {
      const session = terminals.get(id);
      detachTerminal(conn, id);
      if (session?.inputOwner === conn.id) session.inputOwner = null;
      if (session && session.watchers.size === 0 && !session.exited) consoleStore.updateTab(id, session.userId, { status: "detached", lastActiveAt: new Date().toISOString() });
    }
    for (const [, rec] of conn.watchers) {
      try { rec.watcher.removeListener("all", rec.onAll); } catch {}
    }
    conn.watchers.clear();
  });
});

let stopTodoCompletionWorker;
let stopSessionSearchWorker;
let ownedServicesClosePromise = null;
function closeOwnedServices() {
  if (!ownedServicesClosePromise) ownedServicesClosePromise = (async () => {
    await memoryRuntime.close();
    extractionBridge?.close();
    wikiRetrievalBridge?.close();
    await stopSessionSearchWorker?.();
    await stopTodoCompletionWorker?.();
    await voiceAsrGateway.close();
    await remoteAuthorization.close();
    pairingGateway.close();
    cloudAuthGateway?.close();
    await cloudWorkspaces?.close();
    cloudNodeHeartbeat?.stop();
    meshRuntime.close();
    await desktopDiscovery.close();
  })();
  return ownedServicesClosePromise;
}

let processShutdownStarted = false;
function shutdownProcess(signal) {
  if (processShutdownStarted) return;
  processShutdownStarted = true;
  if (signal === "memory-engine-change") {
    serviceReady = false;
    server.close();
    server.closeAllConnections();
    for (const socket of wss.clients) socket.terminate();
  }
  const forceExit = setTimeout(() => {
    globalLogger.error("service shutdown timed out", new Error("shutdown timeout"), { signal });
    process.exit(1);
  }, 5_000);
  forceExit.unref();
  void closeOwnedServices().then(() => {
    clearTimeout(forceExit);
    process.exit(0);
  }).catch((error) => {
    clearTimeout(forceExit);
    globalLogger.error("service shutdown failed", error, { signal });
    process.exit(1);
  });
}

process.on("agentroam:restart-gateway", () => {
  if (processShutdownStarted) return;
  process.send?.({ type: "agentroam:gateway-restart" }, error => {
    if (error) { globalLogger.error("gateway restart could not reach its launcher", error); return; }
    shutdownProcess("memory-engine-change");
  });
});
process.once("SIGINT", () => shutdownProcess("SIGINT"));
process.once("SIGTERM", () => shutdownProcess("SIGTERM"));
server.on("close", () => { void closeOwnedServices(); });
function startWorkspaceRuntime(localOrigin) {
  stopSessionSearchWorker = startSessionSearchWorker(serverBaseDir,
    error => globalLogger.error("Session search worker stopped", error));
  stopTodoCompletionWorker = startTodoCompletionWorker(path.join(serverBaseDir, ".agent-data", "agent.db"),
    error => globalLogger.error("Calendar completion worker stopped", error));
  // Load the server-owned Customer runtime (including persisted schedules)
  // without requiring a desktop/browser visit after a service restart.
  void fetch(`${localOrigin}/api/agent/model`, {
    signal: AbortSignal.timeout(60_000),
    headers: desktopDiscovery.headers(),
  }).then((response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  }).catch((error) => {
    globalLogger.error("Customer runtime initialization failed", error);
    console.error("Customer runtime initialization failed", error);
  });
  void fetch(`${localOrigin}/api/internal/todo-bootstrap`, {
    method: "POST", headers: { ...desktopDiscovery.headers(), "content-type": "application/json" },
    body: "{}", signal: AbortSignal.timeout(60_000),
  }).then(response => { if (!response.ok) throw new Error(`HTTP ${response.status}`); })
    .catch(error => globalLogger.error("Todo initialization failed", error));
  void fetch(`http://127.0.0.1:${server.address().port}/api/internal/memory-bootstrap`, {
    method: "POST", headers: desktopDiscovery.headers(), signal: AbortSignal.timeout(60_000),
  }).then(response => { if (!response.ok) throw new Error(`HTTP ${response.status}`); })
    .catch(error => globalLogger.warn("Memory extraction worker initialization failed", error));
  // Restore collaboration scheduling and its durable history without a browser visit.
  void fetch(`${localOrigin}/api/collaboration`, {
    method: "POST", headers: { ...desktopDiscovery.headers(), "content-type": "application/json" },
    body: JSON.stringify({ action: "groups" }), signal: AbortSignal.timeout(60_000),
  }).then(response => { if (!response.ok) throw new Error(`HTTP ${response.status}`); })
    .catch(error => globalLogger.error("Collaboration initialization failed", error));
}

server.listen(port, process.env.HOST || "127.0.0.1", async () => {
  const boundPort = server.address().port;
  const localOrigin = `http://127.0.0.1:${boundPort}`;
  process.env.AGENTROAM_LOCAL_SERVICE_URL = localOrigin;
  try {
    await desktopDiscovery.publish(boundPort);
    serviceReady = true;
  } catch {
    console.error("Desktop service discovery could not be published");
    server.close();
    return;
  }
  if (!cloudWorkspaces) startWorkspaceRuntime(localOrigin);
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === "IPv4" && !net.internal) urls.push(`http://${net.address}:${port}/web`);
    }
  }
  console.log(`▲ AgentRoam web gateway`);
  console.log(`   local    http://localhost:${port}/web`);
  for (const u of (process.env.HOST === "0.0.0.0" ? urls : [])) console.log(`   network  ${u}`);
  console.log(cloudMode ? "   auth     cloud account required" : "   auth     device pairing required (agentroam pair)");
  console.log(`   roots    ${roots.join(" : ")}`);
});
