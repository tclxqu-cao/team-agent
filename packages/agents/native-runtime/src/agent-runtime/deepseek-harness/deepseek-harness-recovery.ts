import { RuntimeSessionError } from "../types.js";
import { eventDisconnect } from "../transport/run-event-recovery.js";
import { harnessRecord, type HarnessConnection, type HarnessRecord, type HarnessStream } from "./deepseek-harness-client.js";

function invalidHistory(): never {
  throw new RuntimeSessionError("DeepSeek Harness 恢复快照不匹配或事件不连续，未自动重发", "NATIVE_PROTOCOL_ERROR");
}

/** Subscribe first, then fill the gap at that snapshot's immutable inclusive cut. */
export async function resumeHarnessFollow(
  client: HarnessConnection, original: HarnessStream, request: HarnessRecord,
  sessionId: string, cursor: number, signal: AbortSignal,
) {
  const stream = await (original.reopen?.() ?? client.follow(request));
  const close = () => stream.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    const iterator = stream.values[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (first.done) throw eventDisconnect("DeepSeek Harness");
    const snapshot = first.value;
    if (snapshot.type !== "snapshot" || harnessRecord(snapshot.header).id !== sessionId
      || !Number.isSafeInteger(snapshot.cursor) || Number(snapshot.cursor) < cursor) invalidHistory();
    let before = Number(snapshot.cursor) + 1;
    let page = snapshot;
    const missing: HarnessRecord[] = [];
    while (before > cursor + 1) {
      if (!Array.isArray(page.records) || !page.records.length) invalidHistory();
      for (let i = page.records.length - 1; i >= 0 && before > cursor + 1; i--) {
        const frame = harnessRecord(page.records[i]);
        if (frame.type !== "event" || harnessRecord(frame.event).seq !== --before) invalidHistory();
        missing.push(frame);
      }
      if (before <= cursor + 1) break;
      if (!page.hasMore) invalidHistory();
      signal.throwIfAborted();
      const args = { request: { address: request.address, throughSeq: snapshot.cursor, beforeSeq: before, maxMessages: 100 } };
      page = harnessRecord(await (stream.page?.(args) ?? client.request("session/page", args)));
    }
    signal.throwIfAborted();
    return { stream, iterator, missing: missing.reverse() };
  } catch (error) {
    close();
    throw error;
  } finally { signal.removeEventListener("abort", close); }
}
