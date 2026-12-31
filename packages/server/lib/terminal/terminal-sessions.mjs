import { execFile } from "node:child_process";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import pty from "node-pty";
import { decodeOsc7Path, selectDefaultShell } from "../../shell-platform.mjs";
import { consumeTerminalReadyMarker, createTerminalShellLaunch } from "../../shell-integration.mjs";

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

export async function readProcessCwd(shellPid) {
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

const execFileAsync = (cmd, args, opts) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, opts ?? {}, (err, stdout, stderr) => {
      if (err && !stdout) return reject(err);
      resolve({ stdout, stderr, exitCode: err?.code ?? 0 });
    });
  });


export function createTerminalSessions({ consoleStore, serverBaseDir, onExit, clampInt }) {
  // ── persistent terminal sessions (survive client reconnects) ────────────────
  /** @type {Map<string, TerminalSession>} */
  const terminals = new Map();
  const TERMINAL_IDLE_MS = 2 * 60 * 60 * 1000;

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
      onExit(id, exitCode);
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

  return { terminals, startTerminal };
}
