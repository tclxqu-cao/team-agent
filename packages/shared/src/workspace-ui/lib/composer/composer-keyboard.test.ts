import { describe, expect, it } from "vitest";
import { canAcceptPagePrediction, composerKeyAction } from "./composer-keyboard";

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

  it("submits the queued draft on Enter while preserving picker Tab, newlines and IME", () => {
    const queue = { ...running, pickerOpen: true, pickerOptions: 2, queueDraft: true };
    const enter = { key: "Enter", nativeEvent: {} };
    expect(composerKeyAction(enter, queue)).toBe("send");
    expect(composerKeyAction({ ...enter, key: "Tab" }, queue)).toBe("accept-option");
    expect(composerKeyAction({ ...enter, shiftKey: true }, queue)).toBeNull();
    expect(composerKeyAction({ ...enter, nativeEvent: { isComposing: true } }, queue)).toBeNull();
    expect(composerKeyAction({ ...enter, nativeEvent: { keyCode: 229 } }, queue)).toBeNull();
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

  it("sends the visible prediction on plain Enter and the draft after Tab", () => {
    const state = { running: false, pickerOpen: false, predictionVisible: true };
    const enter = { key: "Enter", nativeEvent: {} };
    expect(composerKeyAction(enter, state)).toBe("send-prediction");
    expect(composerKeyAction({ key: "Enter" } as KeyboardEvent, state)).toBe("send-prediction");
    expect(composerKeyAction({ ...enter, key: "Tab" }, state)).toBe("accept-prediction");
    expect(composerKeyAction(enter, { ...state, predictionVisible: false })).toBe("send");
    expect(composerKeyAction(enter, { ...state, pickerOpen: true, pickerOptions: 1 })).toBe("accept-option");
    expect(composerKeyAction({ ...enter, shiftKey: true }, state)).toBeNull();
    expect(composerKeyAction({ ...enter, repeat: true }, state)).toBeNull();
    expect(composerKeyAction({ ...enter, defaultPrevented: true }, state)).toBeNull();
    expect(composerKeyAction({ ...enter, nativeEvent: { isComposing: true } }, state)).toBeNull();
    expect(composerKeyAction({ key: "Enter", keyCode: 229 } as KeyboardEvent, state)).toBeNull();
    for (const modifier of ["altKey", "metaKey", "ctrlKey"]) {
      expect(composerKeyAction({ ...enter, [modifier]: true }, state)).not.toBe("send-prediction");
    }
  });

  it("leaves Enter on a focused prediction button to its native action", () => {
    const button = { matches: (selector: string) => selector.includes(".composer-prediction-actions button") };
    const textarea = {
      ownerDocument: { activeElement: button },
      closest: () => ({ contains: () => true }),
    } as unknown as HTMLTextAreaElement;
    expect(canAcceptPagePrediction(textarea, "Enter")).toBe(false);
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
