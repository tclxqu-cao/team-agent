import { expect, it } from "vitest";
import Database from "better-sqlite3";
import { SharedRooms, SQLiteSharedRoomRepository } from "@agent/collaboration";
import { expectEcho, shareDelta, shareVersion } from "./share-delta";

it("repairs a legacy partial answer in place and streams later revisions without moving replies", () => {
  const db = new Database(":memory:");
  try {
    const rooms = new SharedRooms(new SQLiteSharedRoomRepository(db));
    const host = { userId: "owner", name: "Host", node: "pc" };
    const first = { id: "stable", author: "Agent", text: "文".repeat(29) };
    const publish = { op: "publish", source: "session", messages: [first] };
    const room = rooms.host(host, publish)!;
    const read = () => rooms.read(room.token, host.userId).messages;
    const original = read()[0];
    rooms.write(room.token, { id: host.userId, name: "Host" }, {
      op: "send", id: first.id, text: "follow-up", reply: original.seq,
    });
    const reply = read()[1];
    let sent = [first.id];
    for (const text of ["文".repeat(610), "文".repeat(611), "文".repeat(610) + "。"]) {
      const message = { ...first, text };
      const { changed, checkpoint } = shareDelta([message], sent);
      expect(changed).toEqual([message]);
      const sync = { op: "sync", source: "session", room: room.room, messages: changed };
      rooms.host(host, sync);
      rooms.host(host, sync);
      expect(read()).toEqual([{ ...original, text }, reply]);
      expect(shareDelta([message], checkpoint).changed).toEqual([]);
      sent = checkpoint;
    }
    const frozen = rooms.host(host, { ...publish, source: "snapshot", snapshot: true })!;
    rooms.host(host, { op: "sync", source: "snapshot", messages: [{ ...first, text: "changed" }] });
    expect(rooms.read(frozen.token).messages[0].text).toBe(first.text);
  } finally {
    db.close();
  }
});

it("consumes a dispatched user echo once, preserving other messages with identical text", () => {
  const prompt = { id: "old", text: "@opencode test", author: "分享者" };
  const sent = [shareVersion(prompt)];
  expectEcho(sent, 109, prompt.text);
  expectEcho(sent, 109, prompt.text);
  const pending = shareDelta([prompt], sent).checkpoint;
  const echo = { ...prompt, id: "mirrored" };
  const answer = { ...prompt, id: "answer", author: "Agent" };
  const repeat = { ...prompt, id: "new" };
  const messages = [prompt, answer, echo, repeat];
  const delta = shareDelta(messages, pending);
  expect(delta.changed).toEqual([answer, repeat]);
  expect(shareDelta(messages, delta.checkpoint).changed).toEqual([]);
});
