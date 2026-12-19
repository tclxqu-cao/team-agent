import { describe, expect, it } from "vitest";
import { queueDropTarget } from "./QueuedMessageList";

describe("queueDropTarget", () => {
  const rows = [
    { id: "first", top: 100, bottom: 138 },
    { id: "second", top: 138, bottom: 184 },
    { id: "third", top: 184, bottom: 222 },
  ];

  it("uses each row's actual height for upward and downward drops", () => {
    expect(queueDropTarget(rows, 137)).toBe("first");
    expect(queueDropTarget(rows, 138)).toBe("second");
    expect(queueDropTarget(rows, 183)).toBe("second");
    expect(queueDropTarget(rows, 184)).toBe("third");
  });

  it("accepts a slight overshoot at either end but cancels outside the queue", () => {
    expect(queueDropTarget(rows, 95)).toBe("first");
    expect(queueDropTarget(rows, 227)).toBe("third");
    expect(queueDropTarget(rows, 40)).toBeUndefined();
    expect(queueDropTarget(rows, 280)).toBeUndefined();
    expect(queueDropTarget([], 100)).toBeUndefined();
  });
});
