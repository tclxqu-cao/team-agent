import { beforeEach, describe, expect, it, vi } from "vitest";
import { createJSONStorage } from "zustand/middleware";
import {
  getDefaultWakeEnabled,
  migrateUIPreferences,
  normalizePinnedSessionIds,
  useUIStore,
  SKINS,
} from "./uiStore";

vi.hoisted(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
});

beforeEach(() => {
  const values = new Map<string, string>();
  const localStorageMock = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
    clear: () => values.clear(),
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() { return values.size; },
  };
  vi.stubGlobal("localStorage", localStorageMock);
  useUIStore.persist.setOptions({ storage: createJSONStorage(() => localStorageMock) });
  useUIStore.setState(useUIStore.getInitialState());
});

describe("wake listening defaults", () => {
  it("keeps wake listening enabled for the desktop renderer", () => {
    expect(getDefaultWakeEnabled(false)).toBe(true);
  });

  it("starts the web shell with wake listening disabled", () => {
    expect(getDefaultWakeEnabled(true)).toBe(false);
  });

  it("persists a normalized phrase and restores the default when it is cleared", () => {
    useUIStore.getState().setWakeWord("  你好 Agent  ");
    expect(JSON.parse(localStorage.getItem("agent-ui-prefs")!).state.wakeWord).toBe("你好 Agent");
    useUIStore.getState().setWakeWord("   ");
    expect(useUIStore.getState().wakeWord).toBe("小智");
  });
});

describe("dashboard session display preference", () => {
  it("persists the merged view and restores it when preferences are rehydrated", async () => {
    useUIStore.getState().setDashboardSessionsMerged(true);
    const saved = localStorage.getItem("agent-ui-prefs")!;
    expect(JSON.parse(saved).state.dashboardSessionsMerged).toBe(true);
    useUIStore.getState().setDashboardSessionsMerged(false);
    localStorage.setItem("agent-ui-prefs", saved);
    await useUIStore.persist.rehydrate();
    expect(useUIStore.getState().dashboardSessionsMerged).toBe(true);
  });

  it("migrates boolean display preferences while older or invalid preferences keep the default", () => {
    expect(migrateUIPreferences({ dashboardSessionsMerged: true }, 3)).toMatchObject({ dashboardSessionsMerged: true });
    expect(migrateUIPreferences({ dashboardSessionsMerged: false }, 3)).toMatchObject({ dashboardSessionsMerged: false });
    expect(migrateUIPreferences({ dashboardSessionsMerged: "true" }, 3)).not.toHaveProperty("dashboardSessionsMerged");
    expect(migrateUIPreferences({}, 3)).not.toHaveProperty("dashboardSessionsMerged");
  });
});

describe("undated calendar todo preferences", () => {
  it("defaults existing users to unfinished first and newest created first", async () => {
    localStorage.setItem("agent-ui-prefs", JSON.stringify({ version: 5, state: { skin: "glass" } }));
    await useUIStore.persist.rehydrate();
    expect(useUIStore.getState()).toMatchObject({
      skin: "glass", calendarTodoOrder: "created-desc", calendarUnfinishedFirst: true,
    });
  });

  it.each(["created-desc", "created-asc", "completed-desc", "completed-asc"] as const)(
    "restores %s independently of an explicit opt-out from unfinished first",
    async order => {
      useUIStore.getState().setCalendarTodoOrder(order);
      useUIStore.getState().setCalendarUnfinishedFirst(false);
      const saved = localStorage.getItem("agent-ui-prefs")!;
      useUIStore.setState(useUIStore.getInitialState());
      localStorage.setItem("agent-ui-prefs", saved);
      await useUIStore.persist.rehydrate();
      expect(useUIStore.getState()).toMatchObject({ calendarTodoOrder: order, calendarUnfinishedFirst: false });
      useUIStore.getState().setCalendarUnfinishedFirst(true);
      expect(JSON.parse(localStorage.getItem("agent-ui-prefs")!).state)
        .toMatchObject({ calendarTodoOrder: order, calendarUnfinishedFirst: true });
    },
  );

  it("only migrates recognized orders and boolean grouping preferences", () => {
    const choice = { calendarTodoOrder: "completed-asc", calendarUnfinishedFirst: false };
    expect(migrateUIPreferences(choice, 4)).toMatchObject(choice);
    const invalid = migrateUIPreferences({ calendarTodoOrder: "invalid", calendarUnfinishedFirst: "false" }, 4);
    expect(invalid).not.toHaveProperty("calendarTodoOrder");
    expect(invalid).not.toHaveProperty("calendarUnfinishedFirst");
  });
});

describe("pinned session preferences", () => {
  it("normalizes malformed, empty, and duplicate persisted IDs", () => {
    expect(normalizePinnedSessionIds(["session-a", "", "session-a", 7, "session-b"])).toEqual([
      "session-a",
      "session-b",
    ]);
    expect(normalizePinnedSessionIds("session-a")).toEqual([]);
    expect(migrateUIPreferences({ pinnedSessionIds: ["session-a", "session-a"] }, 4).pinnedSessionIds)
      .toEqual(["session-a"]);
  });

  it("toggles and removes pinned session IDs without duplicates", () => {
    const store = useUIStore.getState();
    store.togglePinnedSession("session-a");
    useUIStore.getState().togglePinnedSession("session-b");
    useUIStore.getState().togglePinnedSession("session-a");
    useUIStore.getState().togglePinnedSession("session-a");

    expect(useUIStore.getState().pinnedSessionIds).toEqual(["session-b", "session-a"]);
    useUIStore.getState().removePinnedSessions(["session-a", "missing"]);
    expect(useUIStore.getState().pinnedSessionIds).toEqual(["session-b"]);
  });
});

describe("glass skin", () => {
  it("registers a selectable skin without changing navigation or session preferences", () => {
    expect(SKINS.find((skin) => skin.id === "glass")?.label).toBe("毛玻璃");
    useUIStore.setState({ skin: "pearl", navigationLayout: "agent-rail", pinnedSessionIds: ["existing"] });
    useUIStore.getState().setSkin("glass");
    expect(useUIStore.getState()).toMatchObject({ skin: "glass", navigationLayout: "agent-rail", pinnedSessionIds: ["existing"] });
    expect(JSON.parse(localStorage.getItem("agent-ui-prefs")!).state.skin).toBe("glass");
    useUIStore.getState().setSkin("pearl");
    expect(useUIStore.getState().skin).toBe("pearl");
  });
});

describe("navigation layout preferences", () => {
  it.each(SKINS)(
    "switches navigation without changing $label or sessions",
    ({ id: skin }) => {
      useUIStore.setState({ skin, pinnedSessionIds: ["existing"], wakeEnabled: false });
      for (const navigationLayout of ["classic", "agent-rail", "all-sessions"] as const) {
        useUIStore.getState().setNavigationLayout(navigationLayout);
        const expected = { skin, pinnedSessionIds: ["existing"], wakeEnabled: false, navigationLayout };
        expect(useUIStore.getState()).toMatchObject(expected);
        expect(JSON.parse(localStorage.getItem("agent-ui-prefs")!).state).toMatchObject(expected);
      }
      useUIStore.getState().setSkin("pearl");
      expect(useUIStore.getState().navigationLayout).toBe("all-sessions");
    },
  );

  it("enables avatars and date grouping on upgrade, then preserves subsequent toggles", () => {
    const preferences = { navigationLayout: "agent-rail", groupSessionsByDate: false, showSessionPreviews: false };
    expect(migrateUIPreferences(preferences, 6)).toMatchObject({
      navigationLayout: "all-sessions", groupSessionsByDate: true, showSessionPreviews: true,
    });
    expect(migrateUIPreferences(preferences, 7)).toMatchObject(preferences);
  });

  it("migrates a valid preference without accepting skin or chat layout IDs as navigation", () => {
    expect(migrateUIPreferences({ navigationLayout: "classic", skin: "glass" }, 4)).toMatchObject({ navigationLayout: "classic", skin: "glass" });
    expect(migrateUIPreferences({ navigationLayout: "compact" }, 4)).not.toHaveProperty("navigationLayout");
    expect(migrateUIPreferences({}, 4)).not.toHaveProperty("navigationLayout");
  });

  it.each(["focus", "compact"])("retires %s on rehydration while keeping voice and sidebar preferences", async layout => {
    const preferences = { skin: "glass", navigationLayout: "agent-rail", wakeEnabled: true, wakeWord: "你好小智", pinnedSessionIds: ["session-a"] };
    localStorage.setItem("agent-ui-prefs", JSON.stringify({ version: 5, state: { layout, ...preferences } }));
    await useUIStore.persist.rehydrate();
    const saved = JSON.parse(localStorage.getItem("agent-ui-prefs")!).state;
    expect(saved).toMatchObject({ ...preferences, navigationLayout: "all-sessions" });
    expect(saved).not.toHaveProperty("layout");
    expect(useUIStore.getState()).not.toHaveProperty("layout");
  });
});


describe("retired read-aloud preference", () => {
  it("drops automatic read-aloud while retaining wake preferences", () => {
    const restored = migrateUIPreferences({
      skin: "glass", autoSpeak: true, wakeEnabled: true, wakeWord: "小智",
    }, 4);
    expect(restored).not.toHaveProperty("autoSpeak");
    expect(restored).toMatchObject({ skin: "glass", wakeEnabled: true, wakeWord: "小智" });
  });
});

describe("scoped find preferences", () => {
  it("keeps separate shortcuts for the session list and the active conversation", () => {
    expect(useUIStore.getState().searchShortcuts).toEqual({ sessions: "Ctrl+F", messages: "Ctrl+F" });
    const { setSearchShortcut } = useUIStore.getState();
    setSearchShortcut("sessions", "Ctrl+K");
    setSearchShortcut("messages", "⌘+Shift+G");
    expect(JSON.parse(localStorage.getItem("agent-ui-prefs")!).state.searchShortcuts)
      .toEqual({ sessions: "Ctrl+K", messages: "⌘+Shift+G" });
    setSearchShortcut("sessions", "Ctrl+F");
    expect(useUIStore.getState().searchShortcuts).toEqual({ sessions: "Ctrl+F", messages: "⌘+Shift+G" });
  });
});
