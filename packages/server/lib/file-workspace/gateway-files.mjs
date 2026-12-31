import fsp from "node:fs/promises";
import path from "node:path";
import chokidar from "chokidar";
import { HostPathPolicy } from "@agent/core";

export function createGatewayFiles({ filePathPolicy, activeDirectories, globalLogger, clampInt }) {
  function assertAllowed(absPath, userId) {
    try {
      return filePathPolicy.assertAllowed(absPath);
    } catch (error) {
      if (error?.code !== "PATH_OUTSIDE_ROOT") throw error;
      // An existing terminal is an additional workspace on the owner's host.
      const activeCwds = activeDirectories(userId);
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

  return { assertAllowed, fsRead, fsList, mimeFor, watchPath, unwatchPath };
}
