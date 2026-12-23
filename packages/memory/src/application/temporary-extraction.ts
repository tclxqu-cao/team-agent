export interface ExtractionMessage {
  role: "user" | "assistant";
  content: string;
}

/** Project an actual selection into a transcript without including form inputs or approvals. */
export function selectedMemoryDecision(
  question: unknown, options: unknown, fields: unknown, answer: unknown,
): ExtractionMessage | undefined {
  if (typeof question !== "string" || !question.trim() || typeof answer !== "string"
    || !Array.isArray(options) || !options.length || (Array.isArray(fields) && fields.length)) return;
  const labels = options.flatMap(option => typeof option?.label === "string" ? [option.label.trim()] : []);
  const value = answer.trim();
  const selected = labels.includes(value) ? [value] : value.split(", ").map(label => label.trim());
  if (!selected.length || !selected.every(label => label && labels.includes(label))) return;
  return { role: "user", content: `Question: ${question}\nUser selected: ${selected.join(", ")}` };
}

export interface ExtractionReceipt {
  sessionId: string;
  stage: "created" | "submitting" | "submitted" | "committing" | "extracting" | "deleting" | "complete";
  taskId?: string;
}

export interface TemporaryExtractionEngine {
  create(sessionId: string): Promise<void>;
  append(sessionId: string, messages: readonly ExtractionMessage[]): Promise<void>;
  commit(sessionId: string): Promise<string | undefined>;
  wait(taskId: string): Promise<void>;
  remove(sessionId: string): Promise<void>;
  messageCount?(sessionId: string): Promise<number>;
  committedTask?(sessionId: string): Promise<string | undefined>;
}

export async function extractThenDelete(
  engine: TemporaryExtractionEngine,
  initial: ExtractionReceipt,
  messages: readonly ExtractionMessage[],
  checkpoint: (receipt: ExtractionReceipt) => Promise<void>,
): Promise<void> {
  let receipt = initial;
  const advance = async (stage: ExtractionReceipt["stage"], taskId = receipt.taskId) => {
    const next = { ...receipt, stage, taskId };
    await checkpoint(next);
    receipt = next;
  };

  if (receipt.stage === "complete") return;
  if (receipt.stage === "submitting") {
    if (!engine.messageCount) throw new Error("Interrupted extraction submission cannot be reconciled");
    const offset = await engine.messageCount(receipt.sessionId);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > messages.length) throw new Error("Temporary extraction message count does not match its source");
    await engine.append(receipt.sessionId, messages.slice(offset));
    await advance("submitted");
  }
  if (receipt.stage === "committing") {
    if (!engine.committedTask || !engine.messageCount) throw new Error("Interrupted extraction commit cannot be reconciled");
    const task = await engine.committedTask(receipt.sessionId);
    if (task) await advance("extracting", task);
    else if (await engine.messageCount(receipt.sessionId) === messages.length && messages.length > 0) await advance("submitted");
    else throw new Error("Unresolved OpenViking commit; waiting for its background task");
  }
  if (receipt.stage === "created") {
    await engine.create(receipt.sessionId);
    await advance("submitting");
    await engine.append(receipt.sessionId, messages);
    await advance("submitted");
  }
  if (receipt.stage === "submitted") {
    await advance("committing");
    const taskId = await engine.commit(receipt.sessionId);
    await advance(taskId ? "extracting" : "deleting", taskId);
  }
  if (receipt.stage === "extracting") {
    if (!receipt.taskId) throw new Error("Extraction task ID is missing");
    await engine.wait(receipt.taskId);
    await advance("deleting");
  }
  if (receipt.stage === "deleting") {
    await engine.remove(receipt.sessionId);
    await advance("complete");
  }
}
