import { describe, expect, it } from "vitest";
import type { RuntimeProgress } from "@agent/core";
import {
  latestGlobalRuntimeProgress,
  mergeReasoningSummaryDelta,
  reduceRuntimeProgressEvents,
  toolRuntimeProgress,
  upsertRuntimeProgress,
} from "./native-runtime-progress";

const progress = (progressId: string, label: string, toolCallId?: string): RuntimeProgress => ({
  progressId,
  phase: toolCallId ? "tool" : "thinking",
  label,
  ...(toolCallId ? { toolCallId } : {}),
});

describe("native runtime progress", () => {
  it("shows thinking after a Codex turn is accepted even without reasoning events", () => {
    const event = { type: "runtime_progress" as const, progressId: "codex:status", phase: "status" as const, label: "正在开始处理" };
    expect(upsertRuntimeProgress([], event)).toEqual([
      expect.objectContaining({ progressId: "codex:status", phase: "thinking", label: "正在思考" }),
    ]);
    expect(reduceRuntimeProgressEvents([event])).toEqual([
      expect.objectContaining({ phase: "thinking", label: "正在思考" }),
    ]);
  });

  it("replaces matching progress without growing the collection", () => {
    const first = upsertRuntimeProgress([], progress("thinking", "Starting"));
    const next = upsertRuntimeProgress(first, progress("thinking", "Reasoning"));

    expect(next).toEqual([progress("thinking", "Reasoning")]);
    expect(first).toEqual([progress("thinking", "Starting")]);
  });

  it("associates tool progress and keeps the latest unassociated row", () => {
    const values = [
      progress("thinking", "Thinking"),
      progress("tool", "Running shell", "call-1"),
      progress("retry", "Retrying"),
    ];

    expect(toolRuntimeProgress(values, "call-1")?.label).toBe("Running shell");
    expect(latestGlobalRuntimeProgress(values)?.label).toBe("Retrying");
  });

  it("clears a completed compaction without waiting for token usage or hiding other progress", () => {
    expect(reduceRuntimeProgressEvents([
      { type: "runtime_progress", progressId: "context-compaction", phase: "status", label: "正在压缩上下文" },
      { type: "runtime_progress", progressId: "thinking", phase: "thinking", label: "Thinking" },
      { type: "compacted", summary: "摘要", removedMessages: 6 },
    ])).toEqual([progress("thinking", "Thinking")]);
  });

  it("merges summary deltas and clears restored progress after compaction or terminal events", () => {
    const sections = mergeReasoningSummaryDelta(undefined, {
      type: "reasoning_summary_delta",
      itemId: "reasoning-1",
      sectionIndex: 0,
      delta: "Inspect files",
    });
    expect(sections[0].text).toBe("Inspect files");
    expect(reduceRuntimeProgressEvents([
      { type: "runtime_progress", progressId: "context-compaction", phase: "status", label: "正在压缩上下文" },
      { type: "runtime_progress", progressId: "thinking", phase: "thinking", label: "Thinking" },
      {
        type: "context_usage",
        usage: {
          providerId: "mock",
          modelId: "mock",
          maxTokens: 1,
          requestIndex: 1,
          totalTokens: 0,
          ratio: 0,
          estimationMode: "heuristic",
          segments: [],
        },
      },
    ])).toEqual([progress("thinking", "Thinking")]);
    expect(reduceRuntimeProgressEvents([
      { type: "runtime_progress", progressId: "thinking", phase: "thinking", label: "Thinking" },
      { type: "done", finalText: "Done" },
    ])).toEqual([]);
  });
});
