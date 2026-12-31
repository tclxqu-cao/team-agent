import { describe, expect, it } from "vitest";
import { DEFAULT_SEARCH_SHORTCUT, matchesSearchShortcut, searchChord } from "./search-shortcuts";

const ctrlF = { ctrlKey: true, altKey: false, shiftKey: false, metaKey: false, key: "f" };
const cmdF = { ...ctrlF, ctrlKey: false, metaKey: true };

describe("workspace find shortcuts", () => {
  it("accepts Ctrl+F and Command+F by default", () => {
    expect(DEFAULT_SEARCH_SHORTCUT).toBe("Ctrl+F");
    expect(matchesSearchShortcut(ctrlF, DEFAULT_SEARCH_SHORTCUT)).toBe(true);
    expect(matchesSearchShortcut(cmdF, DEFAULT_SEARCH_SHORTCUT)).toBe(true);
  });

  it("only matches the recorded modifiers and ignores case", () => {
    const custom = { ...ctrlF, key: "k", shiftKey: true };
    expect(searchChord(custom)).toBe("Ctrl+Shift+K");
    expect(matchesSearchShortcut({ ...custom, key: "K" }, "Ctrl+Shift+K")).toBe(true);
    expect(matchesSearchShortcut({ ...custom, shiftKey: false }, "Ctrl+Shift+K")).toBe(false);
    expect(matchesSearchShortcut(cmdF, "Ctrl+Shift+K")).toBe(false);
    expect(searchChord({ ...cmdF, key: "3" })).toBe("⌘+3");
  });

  it("leaves typing, modifier-only, AltGr and mixed Ctrl/Command events alone", () => {
    expect(searchChord({ ...ctrlF, ctrlKey: false })).toBeNull();
    expect(searchChord({ ...ctrlF, key: "Control" })).toBeNull();
    expect(searchChord({ ...ctrlF, altKey: true })).toBeNull();
    expect(searchChord({ ...ctrlF, metaKey: true })).toBeNull();
  });
});
