import Database from "better-sqlite3";
import { splitMemoryReference } from "@agent/core/browser";
import { codexRolloutDialog, isCodexRolloutFile, isCompressedCodexRollout, openCodexRollout } from "@agent/native-runtime";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

const internalNames = new Set(["__goal__", "__interrupt__", "__compaction_checkpoint__"]);
const dialogRoles = new Set(["user", "assistant"]);
const maxRecordBytes = 2 * 1024 * 1024;
const maxSnapshotRecordBytes = 4 * 1024 * 1024;
const maxMessageChars = 128 * 1024;
const maxBatchBytes = 512 * 1024;
const maxBatchMessages = 256;
const maxSnapshotBytes = 24 * 1024 * 1024;
const maxSnapshotRows = 25_000;

function copyText(text) {
  // Keep a small extracted string from retaining the complete parsed record in V8.
  return Buffer.from(text, "utf16le").toString("utf16le");
}

export function visibleSearchMessage(locator, role, text, name) {
  if (!dialogRoles.has(role) || internalNames.has(name) || typeof text !== "string") return [];
  text = (role === "user" ? splitMemoryReference(text).content : text).slice(0, maxMessageChars);
  if (!text.trim()) return [];
  return [{
    locator: copyText(String(locator)), role, text: copyText(text),
    fingerprint: createHash("sha256").update(text).digest("hex"),
  }];
}

const json = (value) => {
  try { return JSON.parse(value); }
  catch { return null; }
};
const encodeSessionId = (agent, id) => `runtime:${agent}:${Buffer.from(id).toString("base64url")}`;
function textParts(parts) {
  if (typeof parts === "string") return parts.slice(0, maxMessageChars);
  if (!Array.isArray(parts)) return "";
  let text = "";
  for (const part of parts) {
    if (!part || !["text", "input_text", "output_text"].includes(part.type) || typeof part.text !== "string") continue;
    if (text) text += "\n";
    text += part.text.slice(0, maxMessageChars - text.length);
    if (text.length >= maxMessageChars) break;
  }
  return text;
}

export function sessionSearchRoots(env = process.env, home = homedir()) {
  const openCodeRoot = env.XDG_DATA_HOME?.trim()
    || (process.platform === "win32" && env.LOCALAPPDATA?.trim())
    || join(home, ".local", "share");
  return {
    files: {
      codex: resolve(env.CODEX_HOME?.trim() || join(home, ".codex"), "sessions"),
      "claude-code": join(home, ".claude", "projects"),
      qoder: join(home, ".qoder", "projects"),
      workbuddy: join(env.WORKBUDDY_CONFIG_DIR || env.CODEBUDDY_CONFIG_DIR || join(home, ".workbuddy"), "projects"),
    },
    openCode: join(openCodeRoot, "opencode", "opencode.db"),
    zcode: join(home, ".zcode", "cli", "db", "db.sqlite"),
  };
}

export function fileSearchSessionId(agent, path) {
  if (agent === "codex" ? !isCodexRolloutFile(path) : !path.endsWith(".jsonl")) return null;
  const filename = basename(path, isCompressedCodexRollout(path) ? ".jsonl.zst" : ".jsonl");
  const nativeId = agent === "codex"
    ? /^rollout-.*-([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i.exec(filename)?.[1]
    : /^[a-zA-Z0-9_-]+$/.test(filename) && !filename.startsWith("agent-") ? filename : null;
  return nativeId ? encodeSessionId(agent, nativeId) : null;
}

export async function* transcriptPaths(root, depth, agent) {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isFile() && fileSearchSessionId(agent, path)) yield path;
    else if (depth && entry.isDirectory()) yield* transcriptPaths(path, depth - 1, agent);
  }
}

export function codexSearchMessages(row, locator) {
  const message = codexRolloutDialog(row, maxMessageChars);
  return message ? visibleSearchMessage(message.id ?? locator, message.role, message.text, message.name) : [];
}

function claudeSearchMessages(row, locator) {
  if (row.isSidechain || row.isMeta || row.isCompactSummary || row.isVisibleInTranscriptOnly) return [];
  return visibleSearchMessage(row.uuid ?? locator, row.type, textParts(row.message?.content), row.message?.name);
}

function qoderBranch(rows) {
  // Use the active branch, including attachment nodes in its parent chain.
  const nodes = new Map();
  let leaf;
  let explicitLeaf;
  for (const row of rows) {
    if (typeof row.uuid === "string") {
      nodes.set(row.uuid, row);
      if (dialogRoles.has(row.type) && !row.isSidechain) leaf = row.uuid;
    }
    if (row.type === "active-leaf" && (typeof row.leafUuid === "string" || row.leafUuid === null)) {
      explicitLeaf = row.leafUuid;
    }
  }
  if (explicitLeaf !== undefined) leaf = explicitLeaf;
  if (leaf && !nodes.has(leaf)) throw new Error("Unknown history revision");
  const seen = new Set();
  const branch = [];
  for (let id = leaf; id && nodes.has(id);) {
    if (seen.has(id)) throw new Error("History contains a parent cycle");
    seen.add(id);
    const row = nodes.get(id);
    branch.push(row);
    id = row.parentUuid;
  }
  return branch.reverse();
}

function snapshotFileMessages(agent, rows) {
  if (agent === "qoder") return qoderBranch(rows).flatMap(row => claudeSearchMessages(row, row.uuid));
  const latest = new Map();
  for (const [i, row] of rows.entries()) {
    if (row.type !== "message") continue;
    const locator = row.id ?? i;
    latest.set(locator, visibleSearchMessage(locator, row.role, textParts(row.content), row.name));
  }
  return [...latest.values()].flat();
}

export function transcriptStamp(info, agent) {
  // Invalidate old Codex offsets once so unchanged transcripts also gain user items.
  const fileId = `${agent === "codex" ? "codex-v2:" : ""}${info.dev}:${info.ino}:${info.birthtimeMs}`;
  return { fileId, stamp: `${fileId}:${info.size}:${info.mtimeMs}` };
}

export async function* fileSearchUpdates(agent, path, progress) {
  const sessionId = fileSearchSessionId(agent, path);
  if (!sessionId) return;
  const info = await lstat(path);
  if (!info.isFile()) return;
  const compressed = agent === "codex" && isCompressedCodexRollout(path);
  if (compressed) {
    const plain = await lstat(path.slice(0, -".zst".length)).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (plain?.isFile()) return;
  }
  const { fileId, stamp } = transcriptStamp(info, agent);
  if (progress?.stamp === stamp) return;
  const appendOnly = agent === "codex" || agent === "claude-code";
  const recordLimit = appendOnly ? maxRecordBytes : maxSnapshotRecordBytes;
  const partialStamp = `${stamp}:partial`;
  const previousSize = Number(progress?.stamp.slice(fileId.length + 1).split(":")[0]);
  let append = appendOnly && !compressed && progress?.file_id === fileId
    && (info.size > previousSize || progress.stamp === partialStamp);
  const start = append ? progress.position : 0;
  let position = start;
  let completePosition = start;
  let tail = Buffer.alloc(0);
  let skippingRecord = false;
  const rows = [];
  let messages = [];
  let batchBytes = 0;
  let snapshotBytes = 0;
  const stillReadable = async () => {
    const after = await lstat(path);
    if (compressed) return transcriptStamp(after, agent).stamp === stamp;
    return transcriptStamp(after, agent).fileId === fileId && after.size >= info.size;
  };

  if (info.size > start) {
    const input = compressed ? openCodexRollout(path, info.size - 1) : createReadStream(path, { start, end: info.size - 1 });
    for await (const bytes of input) {
      let cursor = 0;
      for (let newline = bytes.indexOf(10); newline !== -1; newline = bytes.indexOf(10, cursor)) {
        const bytesOfLine = bytes.subarray(cursor, newline);
        const locator = `offset:${position}`;
        position += tail.length + bytesOfLine.length + 1;
        completePosition = position;
        const recordBytes = tail.length + bytesOfLine.length;
        const oversizedRecord = skippingRecord || recordBytes > recordLimit;
        if (oversizedRecord && !appendOnly) {
          yield { sessionId, scope: agent, stamp, oversizedSnapshot: true };
          return;
        }
        if (!oversizedRecord) {
          const row = json(tail.length ? Buffer.concat([tail, bytesOfLine]).toString() : bytesOfLine.toString());
          if (row && typeof row === "object") {
            if (appendOnly) {
              const found = agent === "codex" ? codexSearchMessages(row, locator) : claudeSearchMessages(row, locator);
              for (const message of found) {
                messages.push(message);
                batchBytes += Buffer.byteLength(message.text);
              }
            } else if (agent === "qoder" || row.type === "message") {
              const content = textParts(agent === "qoder" ? row.message?.content : row.content);
              snapshotBytes += recordBytes;
              if (snapshotBytes > maxSnapshotBytes || rows.length >= maxSnapshotRows) {
                // A snapshot must keep its complete branch and replacement semantics.
                yield { sessionId, scope: agent, stamp, oversizedSnapshot: true };
                return;
              }
              if (agent === "qoder") rows.push({
                type: row.type, uuid: row.uuid, parentUuid: row.parentUuid, leafUuid: row.leafUuid,
                isMeta: row.isMeta, isSidechain: row.isSidechain, isCompactSummary: row.isCompactSummary,
                isVisibleInTranscriptOnly: row.isVisibleInTranscriptOnly,
                message: { name: row.message?.name, content: copyText(content) },
              });
              else rows.push({ type: row.type, id: row.id, role: row.role, name: row.name, content: copyText(content) });
            }
          }
        }
        tail = Buffer.alloc(0);
        skippingRecord = false;
        cursor = newline + 1;
        if (batchBytes >= maxBatchBytes || messages.length >= maxBatchMessages) {
          if (!(await stillReadable())) return;
          yield { sessionId, scope: agent, stamp: partialStamp, fileId, position: completePosition, append, messages };
          messages = [];
          batchBytes = 0;
          append = true;
        }
      }
      const remainder = bytes.subarray(cursor);
      if (skippingRecord || tail.length + remainder.length > recordLimit) {
        position += tail.length + remainder.length;
        tail = Buffer.alloc(0);
        skippingRecord = true;
      } else if (remainder.length) {
        tail = Buffer.concat([tail, remainder]);
      }
    }
  }
  if (!(await stillReadable()) || (!appendOnly && (tail.length || skippingRecord))) return;
  if (compressed && tail.length && !skippingRecord) {
    // A completed compressed stream cannot receive the rest of an open line.
    const row = json(tail.toString());
    if (row && typeof row === "object") {
      messages.push(...codexSearchMessages(row, `offset:${position}`));
      completePosition = position + tail.length;
    }
  }
  yield {
    sessionId, scope: agent, stamp, fileId, position: completePosition, append,
    messages: appendOnly ? messages : snapshotFileMessages(agent, rows),
  };
}

export function withReadOnlyHistory(path, read) {
  const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 25 });
  try { return read(db); }
  finally { db.close(); }
}

function nativeDbFlavor(db, agent) {
  if (agent !== "opencode") return agent;
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_v2'").get()
    ? "opencode-v2" : "opencode";
}

export function listDatabaseSessions(db, agent) {
  const flavor = nativeDbFlavor(db, agent);
  if (flavor === "customer-agent") return db.prepare(`
    SELECT id, updated, (SELECT MAX(messages.id) FROM messages WHERE session_id=sessions.id) AS tail
    FROM sessions WHERE id != 'personal-agent' AND id NOT LIKE 'personal-agent:%' ORDER BY updated DESC
  `).all();
  const table = flavor === "opencode-v2" ? "session_v2" : "session";
  const visible = db.pragma(`table_info(${table})`).some(column => column.name === "time_deleted")
    ? "WHERE time_deleted IS NULL" : "";
  const messageTable = flavor === "opencode-v2" ? "session_message" : "message";
  const sequence = flavor === "opencode-v2" ? "seq" : "time_created";
  return db.prepare(`
    SELECT s.id, s.time_updated AS updated,
      (SELECT m.id || ':' || m.time_updated FROM ${messageTable} m WHERE m.session_id=s.id
       ORDER BY m.${sequence} DESC, m.id DESC LIMIT 1) AS tail
    FROM ${table} s ${visible} ORDER BY updated DESC
  `).all();
}

export function databaseSearchSessionId(agent, id) {
  return agent === "customer-agent" ? id : encodeSessionId(agent, id);
}

export function* databaseSearchMessages(db, agent, id) {
  const flavor = nativeDbFlavor(db, agent);
  if (flavor === "customer-agent") {
    const rows = db.prepare(`
      SELECT id, role, substr(content, 1, ?) AS content, name
      FROM messages WHERE session_id = ? AND role IN ('user','assistant') ORDER BY id
    `).iterate(maxMessageChars, id);
    for (const row of rows) yield* visibleSearchMessage(row.id, row.role, row.content, row.name);
    return;
  }
  if (flavor === "opencode-v2") {
    const rows = db.prepare(`
      SELECT id, type, data FROM session_message
      WHERE session_id = ? AND type IN ('user','assistant') AND length(CAST(data AS BLOB)) <= ? ORDER BY seq
    `).iterate(id, maxRecordBytes);
    for (const row of rows) {
      const data = json(row.data);
      yield* visibleSearchMessage(row.id, row.type, row.type === "user" ? data?.text : textParts(data?.content));
    }
    return;
  }

  const rows = db.prepare(`
    SELECT id, data FROM message
    WHERE session_id = ? AND length(CAST(data AS BLOB)) <= ? ORDER BY time_created, id
  `).iterate(id, maxRecordBytes);
  const parts = db.prepare(`
    SELECT data FROM part WHERE message_id = ? AND session_id = ?
    AND length(CAST(data AS BLOB)) <= ? ORDER BY time_created, id
  `);
  for (const row of rows) {
    const data = json(row.data);
    if (!dialogRoles.has(data?.role) || data?.semantics?.uiVisibility === "hidden"
      || data?.semantics?.transcriptVisibility === "hidden") continue;
    let text = "";
    for (const part of parts.iterate(row.id, id, maxRecordBytes)) {
      const block = json(part.data);
      if (block?.type !== "text" || block.synthetic || block.ignored || typeof block.text !== "string") continue;
      if (text) text += "\n";
      text += block.text.slice(0, maxMessageChars - text.length);
      if (text.length >= maxMessageChars) break;
    }
    yield* visibleSearchMessage(row.id, data.role, text);
  }
}
