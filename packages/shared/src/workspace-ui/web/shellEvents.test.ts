import { describe, expect, it } from "vitest";
import { readSettingsFullscreen, SETTINGS_FULLSCREEN_EVENT } from "./shellEvents";

describe("settings fullscreen shell bridge", () => {
  const origin = "https://agent.test";
  const source = {} as MessageEventSource;

  it("accepts same-origin fullscreen true and false messages from a frame source", () => {
    expect(readSettingsFullscreen({
      origin, source, data: { type: SETTINGS_FULLSCREEN_EVENT, fullscreen: true },
    }, origin)).toEqual({ fullscreen: true, source });
    expect(readSettingsFullscreen({
      origin, source, data: { type: SETTINGS_FULLSCREEN_EVENT, fullscreen: false },
    }, origin)).toEqual({ fullscreen: false, source });
  });

  it("rejects cross-origin, sourceless, or malformed messages", () => {
    const data = { type: SETTINGS_FULLSCREEN_EVENT, fullscreen: true };
    expect(readSettingsFullscreen({ origin: "https://evil.test", source, data }, origin)).toBeNull();
    expect(readSettingsFullscreen({ origin, source: null, data }, origin)).toBeNull();
    expect(readSettingsFullscreen({ origin, source, data: { ...data, fullscreen: "true" } }, origin)).toBeNull();
    expect(readSettingsFullscreen({ origin, source, data: { type: "other", fullscreen: true } }, origin)).toBeNull();
    expect(readSettingsFullscreen({ origin, source, data: null }, origin)).toBeNull();
  });
});
