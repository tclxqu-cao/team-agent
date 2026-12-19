import { describe, expect, it } from "vitest";
import { composerKeyAction } from "./composer-keyboard";

describe("composer keyboard", () => {
  const running = { running: true, pickerOpen: false };

  it.each(["Escape", "Enter"])("leaves IME %s to candidate selection", (key) => {
    expect(composerKeyAction({ key, nativeEvent: { isComposing: true } }, running)).toBeNull();
    expect(composerKeyAction({ key, nativeEvent: { keyCode: 229 } }, running)).toBeNull();
  });

  it("does not repeat a stop or override an already handled key", () => {
    expect(composerKeyAction({ key: "Escape", repeat: true, nativeEvent: {} }, running)).toBeNull();
    expect(composerKeyAction({ key: "Escape", defaultPrevented: true, nativeEvent: {} }, running)).toBeNull();
  });

  it("dismisses suggestions before stopping and keeps ordinary shortcuts", () => {
    expect(composerKeyAction({ key: "Escape", nativeEvent: {} }, { ...running, pickerOpen: true })).toBe("dismiss-picker");
    expect(composerKeyAction({ key: "Escape", nativeEvent: {} }, running)).toBe("abort");
    expect(composerKeyAction({ key: "Escape", nativeEvent: {} }, { ...running, running: false })).toBeNull();
    expect(composerKeyAction({ key: "Enter", nativeEvent: {} }, running)).toBe("send");
    expect(composerKeyAction({ key: "Enter", shiftKey: true, nativeEvent: {} }, running)).toBeNull();
  });

  it("accepts native page Tab events with the same IME and navigation guards", () => {
    const state = { running: false, pickerOpen: false, predictionVisible: true };
    const tab = (overrides: Partial<KeyboardEvent> = {}) =>
      composerKeyAction({ key: "Tab", ...overrides } as KeyboardEvent, state);
    expect(tab()).toBe("accept-prediction");
    expect(tab({ isComposing: true })).toBeNull();
    expect(tab({ keyCode: 229 })).toBeNull();
    expect(tab({ defaultPrevented: true })).toBeNull();
    expect(tab({ shiftKey: true })).toBeNull();
    expect(tab({ repeat: true })).toBeNull();
  });

  it("accepts a visible prediction with plain Tab, preserving picker, IME and navigation keys", () => {
    const state = { running: false, pickerOpen: false, predictionVisible: true };
    expect(composerKeyAction({ key: "Tab", nativeEvent: {} }, state)).toBe("accept-prediction");
    expect(composerKeyAction({ key: "Tab", repeat: true, nativeEvent: {} }, state)).toBeNull();
    expect(composerKeyAction({ key: "Tab", nativeEvent: { keyCode: 229 } }, state)).toBeNull();
    expect(composerKeyAction({ key: "Tab", ctrlKey: true, nativeEvent: {} }, state)).toBeNull();
    expect(composerKeyAction({ key: "Tab", shiftKey: true, nativeEvent: {} }, state)).toBeNull();
    expect(composerKeyAction({ key: "Tab", nativeEvent: {} }, { ...state, predictionVisible: false })).toBeNull();
    expect(composerKeyAction({ key: "Tab", nativeEvent: { isComposing: true } }, state)).toBeNull();
    expect(composerKeyAction({ key: "Escape", nativeEvent: {} }, state)).toBe("dismiss-prediction");
    expect(composerKeyAction({ key: "Tab", nativeEvent: {} }, { ...state, pickerOpen: true, pickerOptions: 2 })).toBe("accept-option");
  });
});
