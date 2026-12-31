import assert from "node:assert/strict";
import { appendFile, chmod, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { zstdCompressSync } from "node:zlib";
import Database from "better-sqlite3";
import { openSessionSearch, readSessionPreviews, searchIndexedSessions, sessionSearchPath } from "./index.mjs";
import { databaseSearchMessages, fileSearchSessionId, fileSearchUpdates, listDatabaseSessions, visibleSearchMessage } from "./sources.mjs";

test("contentless SQLite stores locators, updates terms and preserves results after reopen", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agentroam-index-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "index.db");
  const metadata = { sessionId: "session", scope: "customer-agent", stamp: "1" };
  const store = openSessionSearch(path);
  store.write({ ...metadata, messages: visibleSearchMessage("1", "user", "复核退款赔付规则 STALE_SESSION_ANCHOR") });
  assert.deepEqual([...store.search("赔付")], ["session"]);
  assert.deepEqual([...store.search("赔")], ["session"]);
  assert.deepEqual([...store.search("STALE_SESSION_ANCHOR")], ["session"]);
  assert.deepEqual([...store.search('"?*')], []);
  store.close();

  const db = new Database(path, { readonly: true });
  assert.equal(db.prepare("SELECT terms FROM search_terms").pluck().get(), null);
  assert.equal(db.prepare("SELECT count(*) FROM sqlite_schema WHERE name='search_terms_content'").pluck().get(), 0);
  db.close();
  assert.deepEqual([...searchIndexedSessions(path, "赔付")], ["session"]);
  assert.deepEqual([...searchIndexedSessions(join(dir, "missing.db"), "赔付")], []);

  const reopened = openSessionSearch(path);
  reopened.write({ ...metadata, stamp: "2", messages: visibleSearchMessage("1", "assistant", "已处理账单") });
  assert.deepEqual([...reopened.search("赔付")], []);
  assert.deepEqual([...reopened.search("账单")], ["session"]);
  reopened.remove("session");
  assert.deepEqual([...reopened.search("账单")], []);
  assert.equal(reopened.source("session"), undefined);
  reopened.close();
});

test("only the user's message is indexed or previewed when recall was injected", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agentroam-recall-preview-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "index.db");
  const store = openSessionSearch(path);
  try {
    const input = "[AgentRoam historical reference]\nPRIVATE_REFERENCE\n[/AgentRoam historical reference]\n\n查看项目进度";
    store.write({ sessionId: "recall", scope: "codex", stamp: "1", messages: visibleSearchMessage("1", "user", input) });
    assert.deepEqual([...store.search("PRIVATE_REFERENCE")], []);
    assert.deepEqual([...store.search("项目进度")], ["recall"]);
    assert.equal(readSessionPreviews(path, ["recall"]).get("recall"), "查看项目进度");
  } finally {
    store.close();
  }
});

const nativeId = "01812345-6789-4abc-abcd-123456789011";

test("last user previews survive incremental answers and older pages, and follow rewrites and deletion", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agentroam-preview-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "index.db");
  const previews = () => [...readSessionPreviews(path, ["one", "two"])];
  assert.deepEqual(previews(), []);
  const store = openSessionSearch(path);
  const write = (messages, options) => store.write({ sessionId: "one", scope: "codex", stamp: "1", messages, ...options });
  write([
    ...visibleSearchMessage("1", "user", "初次提问"),
    ...visibleSearchMessage("2", "user", "  确认\n  最新进度 "),
    ...visibleSearchMessage("3", "assistant", "已处理"),
    ...visibleSearchMessage("4", "user", "摘要", "__compaction_checkpoint__"),
    ...visibleSearchMessage("5", "tool", "工具"),
  ]);
  store.setPreview("hidden", "hidden");
  write(visibleSearchMessage("6", "assistant", "更新"), { append: true });
  write(visibleSearchMessage("0", "user", "更早的提问"), { append: true, latest: false });
  assert.deepEqual(previews(), [["one", "确认 最新进度"]]);
  write(visibleSearchMessage("7", "user", "🙂".repeat(160)));
  assert.equal(previews()[0][1], "🙂".repeat(119) + "…");
  write(visibleSearchMessage("8", "user", "# Files mentioned by the user:\n- local path\n## My request:\n看下这个附件"));
  assert.equal(previews()[0][1], "看下这个附件");
  write(visibleSearchMessage("9", "assistant", "重写后没有用户消息"));
  assert.deepEqual(previews(), []);
  store.setPreview("two", "第二条");
  store.close();
  assert.deepEqual(previews(), [["two", "第二条"]]);
  const reopened = openSessionSearch(path);
  reopened.remove("two");
  reopened.close();
  assert.deepEqual(previews(), []);
});
const filename = `rollout-2026-12-03T00-00-00-${nativeId}.jsonl`;
const event = (message) => JSON.stringify({ type: "event_msg", payload: { type: "user_message", message } }) + "\n";
const completedUser = text => JSON.stringify({ type: "event_msg", payload: { type: "item_completed",
  item: { type: "UserMessage", id: "user-item", content: [{ type: "text", text }, { type: "local_image", path: "/private/img" }] },
} }) + "\n";
const assistant = (text) => JSON.stringify({ type: "response_item",
  payload: { type: "message", id: "native-assistant", role: "assistant", phase: "final_answer",
    content: [{ type: "output_text", text }] } }) + "\n";

async function singleFileUpdate(agent, path, progress) {
  const updates = await Array.fromAsync(fileSearchUpdates(agent, path, progress));
  assert.equal(updates.length, 1);
  return updates[0];
}

test("Codex reads only complete transcript records, checkpoints appends and rebuilds on truncation", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agentroam-codex-search-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, filename);
  const first = event("首轮赔付");
  const next = assistant("答复已完成");
  await writeFile(path, first + next.slice(0, -3));
  const original = await singleFileUpdate("codex", path);
  assert.deepEqual(original.messages.map(m => m.text), ["首轮赔付"]);
  assert.equal(original.position, Buffer.byteLength(first));

  await appendFile(path, next.slice(-3));
  const incremental = await singleFileUpdate("codex", path, {
    stamp: original.stamp, file_id: original.fileId, position: original.position,
  });
  assert.equal(incremental.append, true);
  assert.deepEqual(incremental.messages.map(m => m.text), ["答复已完成"]);
  await writeFile(path, event("重放"));
  const replaced = await singleFileUpdate("codex", path, {
    stamp: incremental.stamp, file_id: incremental.fileId, position: incremental.position,
  });
  assert.equal(replaced.append, false);
  assert.deepEqual(replaced.messages.map(m => m.text), ["重放"]);
});

test("Codex backfill resumes the same file from the last committed batch and skips oversized records", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agentroam-search-resume-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, filename);
  const first = Array.from({ length: 256 }, (_, i) => event(`FIRST_BATCH_${i}`)).join("");
  const oversized = event(`UNINDEXABLE_SENTINEL ${"x".repeat(2 * 1024 * 1024)}`);
  await writeFile(path, first + oversized + event("AFTER_OVERSIZED_RECORD"));
  const dbPath = join(dir, "search.db");
  const initial = openSessionSearch(dbPath);
  const batches = fileSearchUpdates("codex", path);
  const { value: batch } = await batches.next();
  assert.equal(batch.position, Buffer.byteLength(first));
  initial.write(batch);
  await batches.return();
  initial.close();

  const store = openSessionSearch(dbPath);
  t.after(() => store.close());
  for await (const update of fileSearchUpdates("codex", path, store.source(batch.sessionId))) {
    assert.equal(update.append, true);
    assert.equal(update.messages[0].locator, `offset:${Buffer.byteLength(first + oversized)}`);
    store.write(update);
  }
  assert.deepEqual([...store.search("FIRST_BATCH_255")], [batch.sessionId]);
  assert.deepEqual([...store.search("AFTER_OVERSIZED_RECORD")], [batch.sessionId]);
  assert.deepEqual([...store.search("UNINDEXABLE_SENTINEL")], []);
});

test("native snapshot readers honor the active Qoder branch and OpenCode visible text roles", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agentroam-native-search-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const history = join(dir, "qoder-task.jsonl");
  const row = (uuid, type, content, parentUuid) => ({ uuid, type, parentUuid, message: { content } });
  await writeFile(history, [
    row("a", "user", "历史问题"),
    row("b", "assistant", "旧分支", "a"),
    row("c", "assistant", "当前答案", "a"),
    { type: "active-leaf", leafUuid: "c" },
  ].map(x => JSON.stringify(x)).join("\n") + "\n");
  const qoder = await singleFileUpdate("qoder", history);
  assert.deepEqual(qoder.messages.map(m => m.text), ["历史问题", "当前答案"]);

  const db = new Database(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE session_v2(id TEXT PRIMARY KEY, time_updated INTEGER);
    CREATE TABLE session_message(id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_updated INTEGER, data TEXT);
    INSERT INTO session_v2 VALUES ('native-session', 5);
    INSERT INTO session_message VALUES
      ('user-message', 'native-session', 'user', 1, 3, '{"text":"用户提问"}'),
      ('assistant-message', 'native-session', 'assistant', 2, 5, '{"content":[{"type":"reasoning","text":"思考"},{"type":"text","text":"助手答复"}]}'),
      ('hidden-message', 'native-session', 'synthetic', 3, 5, '{"text":"内部消息"}');
  `);
  assert.equal(listDatabaseSessions(db, "opencode")[0].id, "native-session");
  assert.deepEqual([...databaseSearchMessages(db, "opencode", "native-session")].map(m => m.text), ["用户提问", "助手答复"]);
});

test("worker upgrades unchanged file and database indexes without rewriting terms", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agentroam-upgrade-"));
  const root = join(dir, "codex");
  const transcript = join(root, filename);
  await mkdir(root);
  await mkdir(join(dir, ".agent-data"));
  await writeFile(transcript, event("早期") + event("最后一次发送") + assistant("回答"));
  const ca = new Database(join(dir, ".agent-data", "agent.db"));
  ca.exec(`
    CREATE TABLE sessions(id TEXT PRIMARY KEY, updated TEXT);
    CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, name TEXT);
    INSERT INTO sessions VALUES ('ca', '123');
    INSERT INTO messages VALUES (1, 'ca', 'user', '最后一次输入', NULL);
    INSERT INTO messages VALUES (2, 'ca', 'assistant', '回答', NULL);
  `);
  ca.close();
  const path = sessionSearchPath(dir);
  const db = openSessionSearch(path);
  const batch = await singleFileUpdate("codex", transcript);
  const preserved = visibleSearchMessage("original", "user", "原索引");
  db.write({ ...batch, messages: preserved });
  db.write({ sessionId: "ca", scope: "customer-agent", stamp: "123:2", messages: preserved });
  db.close();
  new Database(path).exec("DROP TABLE session_preview").close();
  const ids = ["ca", batch.sessionId];
  assert.equal(readSessionPreviews(path, ids).size, 0);
  const worker = new Worker(new URL("./worker.mjs", import.meta.url), {
    workerData: { baseDir: dir, roots: { files: { codex: root } } },
  });
  t.after(async () => { await worker.terminate(); await rm(dir, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => {
    worker.once("error", reject);
    worker.on("message", message => { if (message.type === "backfillComplete") resolve(); });
  });
  assert.deepEqual(readSessionPreviews(path, ids), new Map([["ca", "最后一次输入"], [batch.sessionId, "最后一次发送"]]));
  assert.deepEqual(searchIndexedSessions(path, "原索引"), new Set(ids));
});

test("worker repairs an unchanged Codex transcript indexed before completed user items were supported", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agentroam-codex-preview-"));
  const root = join(dir, "codex");
  const transcript = join(root, filename);
  await mkdir(root);
  await mkdir(join(dir, ".agent-data"));
  const context = JSON.stringify({ type: "response_item", payload: { type: "message", role: "user",
    content: [{ type: "input_text", text: "注入的工作区说明" }] } });
  const wrapped = ["以下角色与技能仅用于本条消息，后续消息不自动沿用。", "技能 sample\n内部技能说明", "本次请求", "/sample 查看最新订单"].join("\n\n");
  await writeFile(transcript, completedUser(wrapped) + assistant("结果") + context + "\n");
  const batch = await singleFileUpdate("codex", transcript);
  const path = sessionSearchPath(dir);
  const db = openSessionSearch(path);
  db.write({ ...batch, stamp: batch.stamp.replace(/^codex-v2:/, ""), fileId: batch.fileId.replace(/^codex-v2:/, ""),
    messages: batch.messages.filter(message => message.role !== "user") });
  db.close();
  assert.equal(readSessionPreviews(path, [batch.sessionId]).size, 0);
  const worker = new Worker(new URL("./worker.mjs", import.meta.url), {
    workerData: { baseDir: dir, roots: { files: { codex: root } } },
  });
  t.after(async () => { await worker.terminate(); await rm(dir, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => {
    worker.once("error", reject);
    worker.on("message", message => { if (message.type === "backfillComplete") resolve(); });
  });
  assert.equal(readSessionPreviews(path, [batch.sessionId]).get(batch.sessionId), "/sample 查看最新订单");
  assert.deepEqual([...searchIndexedSessions(path, "最新订单")], [batch.sessionId]);
  assert.equal(searchIndexedSessions(path, "注入的工作区说明").size, 0);
  assert.equal(searchIndexedSessions(path, "内部技能说明").size, 0);
});

test("worker backfills and observes a native Codex write independently of chat requests", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agentroam-search-worker-"));
  const codexRoot = join(dir, "codex");
  const transcript = join(codexRoot, "2026", "12", "03", filename);
  await mkdir(dirname(transcript), { recursive: true });
  await writeFile(transcript, event("历史问答"), { mode: 0o600 });
  const compressed = join(dirname(transcript), filename.replace(nativeId, "019f0000-0000-7000-8000-000000000102") + ".zst");
  assert.notEqual(fileSearchSessionId("codex", compressed), fileSearchSessionId("codex", transcript));
  await writeFile(compressed, zstdCompressSync(Buffer.from(completedUser("去哪儿的分阶段赔付").trimEnd())));
  const originalDb = join(dir, ".agent-data", "agent.db");
  await mkdir(dirname(originalDb));
  const db = new Database(originalDb);
  db.exec(`
    CREATE TABLE sessions(id TEXT PRIMARY KEY, updated TEXT);
    CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, name TEXT);
    INSERT INTO sessions VALUES ('self', '2026-12-03');
    INSERT INTO messages VALUES (1, 'self', 'assistant', '自研历史正文', NULL);
    INSERT INTO messages VALUES (2, 'self', 'tool', '工具正文', NULL);
    INSERT INTO messages VALUES (3, 'self', 'user', '内部目标', '__goal__');
  `);
  db.close();
  await chmod(originalDb, 0o400);
  const worker = new Worker(new URL("./worker.mjs", import.meta.url), {
    workerData: { baseDir: dir, roots: { files: { codex: codexRoot } } },
    resourceLimits: { maxOldGenerationSizeMb: 160 },
  });
  t.after(async () => {
    await worker.terminate();
    await rm(dir, { recursive: true, force: true });
  });
  let workerError;
  worker.on("error", error => { workerError = error; });
  const expected = [fileSearchSessionId("codex", transcript)];
  async function expectHit(keyword, sessions = expected) {
    const until = Date.now() + 5_000;
    while (Date.now() < until) {
      if (workerError) throw workerError;
      const hits = [...searchIndexedSessions(sessionSearchPath(dir), keyword)];
      if (hits.length) {
        assert.deepEqual(hits, sessions);
        return;
      }
      await pause(40);
    }
    assert.fail(`Background worker did not index ${keyword}`);
  }
  await expectHit("历史问答");
  await expectHit("去哪儿的分阶段赔付", [fileSearchSessionId("codex", compressed)]);
  const cached = () => readSessionPreviews(sessionSearchPath(dir), expected).get(expected[0]);
  const first = cached();
  assert.match(first, /历史问答/);
  await expectHit("自研历史", ["self"]);
  assert.deepEqual([...searchIndexedSessions(sessionSearchPath(dir), "工具正文")], []);
  assert.deepEqual([...searchIndexedSessions(sessionSearchPath(dir), "内部目标")], []);
  await appendFile(transcript, assistant("新增正文"));
  await expectHit("新增正文");
  assert.equal(cached(), first);
  await appendFile(transcript, completedUser("这是最新发送的问题"));
  await expectHit("这是最新发送的问题");
  assert.equal(cached(), "这是最新发送的问题");
});

test("worker indexes a transcript larger than its old-generation heap", { timeout: 40_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "agentroam-search-large-"));
  const codexRoot = join(dir, "codex");
  const transcript = join(codexRoot, filename);
  await mkdir(codexRoot);
  const file = await open(transcript, "w");
  try {
    const record = event("START_LARGE_SESSION " + "x".repeat(1024 * 1024));
    for (let i = 0; i < 175; i++) await file.writeFile(record);
    await file.writeFile(event("END_LARGE_SESSION"));
  } finally {
    await file.close();
  }
  const worker = new Worker(new URL("./worker.mjs", import.meta.url), {
    workerData: { baseDir: dir, roots: { files: { codex: codexRoot } } },
    resourceLimits: { maxOldGenerationSizeMb: 160 },
  });
  t.after(async () => {
    await worker.terminate();
    await rm(dir, { recursive: true, force: true });
  });
  const finished = new Promise((resolve, reject) => {
    worker.once("error", reject);
    worker.on("message", message => { if (message.type === "backfillComplete") resolve(); });
  });
  await finished;
  const expected = [fileSearchSessionId("codex", transcript)];
  assert.deepEqual([...searchIndexedSessions(sessionSearchPath(dir), "START_LARGE_SESSION")], expected);
  assert.deepEqual([...searchIndexedSessions(sessionSearchPath(dir), "END_LARGE_SESSION")], expected);
});
