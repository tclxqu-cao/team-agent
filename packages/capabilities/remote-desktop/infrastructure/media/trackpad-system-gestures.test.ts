import { describe, expect, it, vi } from "vitest";
import { runTrackpadSystemGesture } from "./trackpad-system-gestures.mjs";

describe("trackpad system gestures", () => {
  it("toggles Mission Control via open command and switches spaces via helper op", async () => {
    const run = vi.fn(async () => ({}));
    const helper = { request: vi.fn(async () => ({ ok: true })) };
    expect(await runTrackpadSystemGesture({ kind: "key", code: "ArrowUp" }, "darwin", helper, null, run)).toBeNull();

    expect(await runTrackpadSystemGesture({ kind: "key", action: "down", code: "GestureMissionControl" }, "darwin", helper, null, run))
      .toEqual({ ok: true, gesture: "mission-control" });
    expect(run).toHaveBeenCalledWith("/usr/bin/open", ["-a", "Mission Control"]);

    const bounds = { originX: -1440, originY: 0, width: 1440, height: 900 };
    await runTrackpadSystemGesture({ kind: "key", action: "down", code: "GestureSpaceNext" }, "darwin", helper, bounds, run);
    expect(helper.request).toHaveBeenLastCalledWith({ op: "switch-space", next: true, x: -720, y: 450 });
    await runTrackpadSystemGesture({ kind: "key", action: "down", code: "GestureSpacePrev" }, "darwin", helper, bounds, run);
    expect(helper.request).toHaveBeenLastCalledWith({ op: "switch-space", next: false, x: -720, y: 450 });

    run.mockClear(); helper.request.mockClear();
    expect(await runTrackpadSystemGesture({ kind: "key", action: "up", code: "GestureSpaceNext" }, "darwin", helper, bounds, run))
      .toEqual({ ok: true, ignoredUp: true });
    expect(run).not.toHaveBeenCalled();
    expect(helper.request).not.toHaveBeenCalled();
  });
});
