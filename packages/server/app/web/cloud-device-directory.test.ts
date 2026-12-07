import { describe, expect, it } from "vitest";
import {
  cloudDeviceCapabilities,
  cloudDeviceLastSeen,
  cloudDevicePlatform,
  parseCloudDevices,
} from "./cloud-device-directory";

describe("cloud device directory", () => {
  it("validates, normalizes and orders online devices first", () => {
    expect(parseCloudDevices({
      devices: [
        {
          id: "offline",
          nodeId: "offline",
          name: "Studio",
          platform: "darwin-arm64",
          capabilities: ["agent-sessions"],
          createdAt: "2026-12-01T00:00:00.000Z",
          lastSeenAt: "2026-12-03T00:00:00.000Z",
          online: false,
          revokedAt: null,
        },
        {
          id: "online",
          nodeId: "online",
          name: "Mac mini",
          platform: "darwin-arm64",
          capabilities: ["agent-sessions", "computer-use"],
          createdAt: "2026-12-01T00:00:00.000Z",
          lastSeenAt: "2026-12-04T00:00:00.000Z",
          online: true,
          revokedAt: null,
        },
        {
          id: "revoked",
          nodeId: "revoked",
          name: "Old Mac",
          platform: "darwin-arm64",
          capabilities: ["agent-sessions"],
          createdAt: "2026-12-01T00:00:00.000Z",
          lastSeenAt: "2026-12-03T00:00:00.000Z",
          online: false,
          revokedAt: "2026-12-03T12:00:00.000Z",
        },
        { id: "invalid" },
      ],
    }).map(device => device.nodeId)).toEqual(["online", "offline"]);
  });

  it("renders device capabilities and timestamps for the mobile menu", () => {
    expect(cloudDevicePlatform("darwin-arm64")).toBe("macOS");
    expect(cloudDevicePlatform("win32-x64")).toBe("Windows");
    expect(cloudDeviceCapabilities(["agent-sessions", "computer-use"])).toBe("Agent 会话 · 电脑操作");
    expect(cloudDeviceLastSeen("2026-12-04T00:00:00.000Z", true, Date.parse("2026-12-04T00:01:00.000Z"))).toBe("在线");
    expect(cloudDeviceLastSeen("2026-12-04T00:00:00.000Z", false, Date.parse("2026-12-04T00:05:00.000Z"))).toBe("最近在线：5 分钟前");
  });
});
