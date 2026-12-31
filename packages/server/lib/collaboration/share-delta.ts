import { createHash } from "node:crypto";

type Entry = { id: string; author: string; text: string };
const fingerprint = (text: string) => createHash("sha256").update(text).digest("hex");

// The wire ID identifies the bubble. The checkpoint identifies the version
// delivered to it. Legacy ID-only checkpoints replay once to repair partial text.
export function shareVersion(message: Entry) {
  return message.id + ":" + fingerprint(message.text);
}

// A session engine replays enqueued user prompts in its own history. Remember
// one expected echo per accepted job without storing prompt text in the cursor.
export function expectEcho(checkpoint: string[], seq: number, text: string) {
  const key = "echo:" + seq + ":";
  if (!checkpoint.some(value => value.startsWith(key))) {
    checkpoint.push(key + Date.now() + ":" + fingerprint(text.trim()));
  }
}

export function shareDelta(messages: Entry[], previous: string[]) {
  const sent = new Set(previous);
  const pending = previous.filter(value => value.startsWith("echo:") &&
    Date.now() - Number(value.split(":")[2]) < 15 * 60_000);
  const checkpoint = messages.map(shareVersion);
  const changed = messages.filter((message, index) => {
    if (sent.has(checkpoint[index])) return false;
    if (message.author === "分享者" && !sent.has(message.id) && pending.length) {
      const suffix = ":" + fingerprint(message.text.trim());
      const match = pending.findIndex(value => value.endsWith(suffix));
      if (match >= 0) {
        pending.splice(match, 1);
        return false;
      }
    }
    return true;
  });
  return { changed, checkpoint: checkpoint.concat(pending) };
}
