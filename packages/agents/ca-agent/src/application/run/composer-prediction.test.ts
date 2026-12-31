import { ComposerPredictions, type AgentEvent, type IModelProvider, type StreamEvent } from "@agent/core";
import { describe, expect, it, vi } from "vitest";
import { withComposerPrediction } from "./composer-prediction.js";

const done = { type: "done", turnId: "t1", finalText: "两个版本有三处差异。" } as const;

function provider(streamChat: IModelProvider["streamChat"]): IModelProvider {
  return { providerId: "openai", modelId: "test", streamChat, countTokens: async () => 0, supportsModel: () => true };
}

describe("CA composer sampling", () => {
  it("skips incomplete replies, unsuccessful turns and stateful AI Hub conversations", async () => {
    const predictions = new ComposerPredictions();
    const model = provider(vi.fn());
    const invalid: Extract<AgentEvent, { type: "done" }>[] = [
      { ...done, turnId: undefined }, { ...done, finalText: " " },
      { ...done, result: { status: "failed", reason: "provider_error", durationMs: 5 } },
      { ...done, result: { status: "completed", reason: "tool_cycle", durationMs: 5 } },
    ];
    for (const event of invalid) {
      expect(withComposerPrediction(predictions, model, "chat", "对比一下", event)).toBe(event);
    }
    expect(withComposerPrediction(predictions, { ...model, providerId: "aihub" }, "chat", "对比一下", done)).toBe(done);
    expect(await predictions.request("chat", "t1")).toBeNull();
    expect(model.streamChat).not.toHaveBeenCalled();
  });

  it("cancels in-flight generation on the next turn and ignores the late result", async () => {
    const predictions = new ComposerPredictions();
    let signal: AbortSignal | undefined;
    const model = provider(async function* (_messages, options) {
      signal = options?.signal;
      await new Promise(resolve => signal!.addEventListener("abort", resolve, { once: true }));
      yield { type: "text_chunk", text: "旧建议" };
    });
    withComposerPrediction(predictions, model, "chat", "对比一下", done);
    const pending = predictions.request("chat", "t1");
    expect(signal?.aborted).toBe(false);
    predictions.clear("chat");
    expect(signal?.aborted).toBe(true);
    await expect(pending).resolves.toBeNull();
  });

  it.each(["tool", "error", "throw", "multiline", "abstain"])("discards %s without leaking partial output", async kind => {
    const predictions = new ComposerPredictions();
    const model = provider(async function* (): AsyncGenerator<StreamEvent> {
      yield { type: "reasoning_delta", text: "internal" };
      yield { type: "text_chunk", text: kind === "abstain" ? "NO_SUGGESTION" : "半句" };
      if (kind === "error") yield { type: "error", message: "interrupted" };
      if (kind === "throw") throw new Error("provider unavailable");
      if (kind === "tool") yield { type: "tool_call", toolCall: { name: "unexpected", id: "1", arguments: {} } };
      if (kind === "multiline") yield { type: "text_chunk", text: "\n另一句" };
      yield { type: "text_done" };
    });
    withComposerPrediction(predictions, model, "chat", "对比一下", done);
    await expect(predictions.request("chat", "t1")).resolves.toBeNull();
  });
});
