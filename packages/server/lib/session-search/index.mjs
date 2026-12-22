import Database from "better-sqlite3";
import { join } from "node:path";
import { PROMPT_FILES_HEADING, PROMPT_REQUEST_HEADING } from "@agent/core/browser";

function previewText(input) {
  let text = input.trim();
  if (text.startsWith(PROMPT_FILES_HEADING)) {
    const start = text.indexOf(PROMPT_REQUEST_HEADING);
    text = start < 0 ? "[附件]" : text.slice(start + PROMPT_REQUEST_HEADING.length).trim() || "[附件]";
  }
  const chars = Array.from(text.slice(0, 256).replace(/\s+/gu, " "));
  return chars.length > 120 ? chars.slice(0, 119).join("") + "…" : chars.join("");
}

/** Only the requested catalog window. The FTS index itself stays contentless. */
export function readSessionPreviews(path, sessionIds) {
  if (!sessionIds.length) return new Map();
  let db;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true, timeout: 5 });
    return new Map(db.prepare(`
      SELECT session_id, preview FROM session_preview
      WHERE session_id IN (SELECT value FROM json_each(?)) AND preview <> ''
    `).raw().all(JSON.stringify(sessionIds)));
  } catch {
    // A missing, locked or pre-upgrade index must not block session navigation.
    return new Map();
  } finally {
    db?.close();
  }
}

export function sessionSearchPath(baseDir) {
  return join(baseDir, ".agent-data", "session-search.db");
}

function terms(text) {
  return text.normalize("NFKC").toLowerCase()
    .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu, " $1 ")
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function openSessionSearch(path, readonly = false) {
  const db = new Database(path, { readonly, fileMustExist: readonly, timeout: 50 });
  if (!readonly) {
    try {
      db.pragma("journal_mode = WAL");
      db.pragma("synchronous = NORMAL");
      db.exec(`
        CREATE TABLE IF NOT EXISTS search_source (
          session_id TEXT PRIMARY KEY, scope TEXT NOT NULL, stamp TEXT NOT NULL,
          file_id TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS search_message (
          id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, locator TEXT NOT NULL,
          fingerprint TEXT NOT NULL, UNIQUE(session_id, locator)
        );
        CREATE TABLE IF NOT EXISTS session_preview (
          session_id TEXT PRIMARY KEY, preview TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE VIRTUAL TABLE IF NOT EXISTS search_terms USING fts5(
          terms, content='', contentless_delete=1
        );
        CREATE TEMP TABLE IF NOT EXISTS search_seen (id INTEGER PRIMARY KEY);
      `);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  const savePreview = readonly ? null : db.prepare(`
    INSERT INTO session_preview(session_id, preview) VALUES (?, ?)
    ON CONFLICT(session_id) DO UPDATE SET preview=excluded.preview WHERE preview <> excluded.preview
  `);
  function setPreview(sessionId, input) {
    savePreview.run(sessionId, previewText(input));
  }
  return {
    setPreview,
    removePreview: sessionId => db.prepare("DELETE FROM session_preview WHERE session_id = ?").run(sessionId),
    close: () => db.close(),
    search(query) {
      const tokens = terms(query);
      if (!tokens.length) return new Set();
      const hits = db.prepare(`
        SELECT DISTINCT message.session_id
        FROM search_terms JOIN search_message AS message ON message.id = search_terms.rowid
        WHERE search_terms MATCH ?
      `).pluck().all('"' + tokens.join(" ") + '"');
      return new Set(hits);
    },
    source(sessionId) {
      return db.prepare("SELECT * FROM search_source WHERE session_id = ?").get(sessionId);
    },
    sources(scope) {
      return db.prepare("SELECT session_id FROM search_source WHERE scope = ?").pluck().all(scope);
    },
    readProgress() {
      return new Map(db.prepare(`
        SELECT s.*, p.session_id IS NULL AS needs_preview FROM search_source s
        LEFT JOIN session_preview p ON p.session_id = s.session_id
      `).all().map(row => [row.session_id, row]));
    },
    write: db.transaction(({ sessionId, scope, stamp, fileId = "", position = 0, messages, append = false, latest = true }) => {
      const findMessage = db.prepare("SELECT id, fingerprint FROM search_message WHERE session_id = ? AND locator = ?");
      const deleteTerms = db.prepare("DELETE FROM search_terms WHERE rowid = ?");
      const deleteMessage = db.prepare("DELETE FROM search_message WHERE id = ?");
      const insertMessage = db.prepare("INSERT INTO search_message(session_id, locator, fingerprint) VALUES (?, ?, ?)");
      const updateMessage = db.prepare("UPDATE search_message SET fingerprint = ? WHERE id = ?");
      const insertTerms = db.prepare("INSERT INTO search_terms(rowid, terms) VALUES (?, ?)");
      const markSeen = db.prepare("INSERT OR IGNORE INTO search_seen(id) VALUES (?)");

      if (!append) db.exec("DELETE FROM search_seen");
      let lastInput;
      for (const { locator, role, text, fingerprint } of messages) {
        if (role === "user") lastInput = text;
        const previous = findMessage.get(sessionId, locator);
        if (previous?.fingerprint === fingerprint) {
          if (!append) markSeen.run(previous.id);
          continue;
        }
        const keywords = terms(text).join(" ");
        if (previous) {
          deleteTerms.run(previous.id);
          if (keywords) {
            updateMessage.run(fingerprint, previous.id);
            insertTerms.run(previous.id, keywords);
            if (!append) markSeen.run(previous.id);
          } else {
            deleteMessage.run(previous.id);
          }
        } else if (keywords) {
          const id = insertMessage.run(sessionId, locator, fingerprint).lastInsertRowid;
          insertTerms.run(id, keywords);
          if (!append) markSeen.run(id);
        }
      }

      if (latest && (lastInput || !append)) setPreview(sessionId, lastInput ?? "");
      if (!append) {
        db.prepare(`
          DELETE FROM search_terms WHERE rowid IN (
            SELECT id FROM search_message WHERE session_id = ? AND id NOT IN (SELECT id FROM search_seen)
          )
        `).run(sessionId);
        db.prepare("DELETE FROM search_message WHERE session_id = ? AND id NOT IN (SELECT id FROM search_seen)").run(sessionId);
        db.exec("DELETE FROM search_seen");
      }
      db.prepare(`
        INSERT INTO search_source(session_id, scope, stamp, file_id, position) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET scope=excluded.scope, stamp=excluded.stamp,
          file_id=excluded.file_id, position=excluded.position
      `).run(sessionId, scope, stamp, fileId, position);
    }),
    remove: db.transaction((sessionId) => {
      db.prepare("DELETE FROM session_preview WHERE session_id = ?").run(sessionId);
      db.prepare("DELETE FROM search_terms WHERE rowid IN (SELECT id FROM search_message WHERE session_id = ?)").run(sessionId);
      db.prepare("DELETE FROM search_message WHERE session_id = ?").run(sessionId);
      db.prepare("DELETE FROM search_source WHERE session_id = ?").run(sessionId);
    }),
  };
}

export function searchIndexedSessions(path, query) {
  if (!query.trim()) return new Set();
  let index;
  try {
    index = openSessionSearch(path, true);
    return index.search(query);
  } catch {
    // FTS5 may be unavailable on an older packaged runtime, or still starting.
    return new Set();
  } finally {
    index?.close();
  }
}
