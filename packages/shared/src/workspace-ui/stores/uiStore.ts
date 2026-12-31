import { DEFAULT_SEARCH_SHORTCUT, type SearchArea } from "../lib/workspaces/search-shortcuts";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { DEFAULT_CALENDAR_TODO_ORDER, isCalendarTodoOrder, type CalendarTodoOrder } from "../lib/calendar/calendar-view";
import {
  DEFAULT_SIDEBAR_SECTION_ORDER,
  moveSectionOrder,
  normalizeSidebarSectionOrder,
  type SidebarSectionKind,
} from "../lib/sessions/unified-sidebar-groups";
import { isBrowserRuntime } from "../web/webLayout";
import { DEFAULT_NAVIGATION_LAYOUT, type NavigationLayout } from "@agent/core/browser";

import { storedNavigationLayout, UI_PREFERENCES_VERSION } from "../../web-console/shell/navigation-layout-preference";
import { desktopWorkspaceStorageKey } from "../lib/messages/workspace-storage-key";

export type SkinId = "pearl" | "plain" | "fog" | "scifi" | "noir" | "mist" | "pine" | "graphite" | "glass";
export const DEFAULT_WAKE_WORD = "小智";

export interface SkinMeta {
  id: SkinId;
  label: string;
  preview: [string, string]; // [bg, accent] for swatch
}

export const SKINS: SkinMeta[] = [
  { id: "glass", label: "毛玻璃", preview: ["#c3dbee", "#357b88"] },
  { id: "pearl", label: "珍珠白", preview: ["#f5f6fa", "#4f6ef7"] },
  { id: "plain", label: "素白", preview: ["#f6f4f6", "#37353b"] },
  { id: "fog", label: "雾白", preview: ["#fafafa", "#1a1c1f"] },
  { id: "scifi", label: "科幻霓虹", preview: ["#050a14", "#22d3ee"] },
  { id: "noir", label: "暗夜黑", preview: ["#0f1115", "#a78bfa"] },
  { id: "mist", label: "雾白靛蓝", preview: ["#f7f8fb", "#4258c4"] },
  { id: "pine", label: "暖灰松绿", preview: ["#f6f7f3", "#356c55"] },
  { id: "graphite", label: "石墨夜色", preview: ["#202630", "#a4bad2"] },
];

export interface UIState {
  skin: SkinId;
  navigationLayout: NavigationLayout;
  searchShortcuts: Record<SearchArea, string>;
  setSearchShortcut: (area: SearchArea, shortcut: string) => void;
  /** 隐藏窗口后持续监听语音唤醒 */
  wakeEnabled: boolean;
  /** 唤醒词（命中即唤起窗口） */
  wakeWord: string;
  /** 侧边栏将进行中的会话排在最前 */
  runningFirst: boolean;
  groupSessionsByDate: boolean;
  showSessionPreviews: boolean;
  /** 会话看板合并群聊与各 Agent 的运行会话 */
  dashboardSessionsMerged: boolean;
  /** 日历中无日期待办的排序与分组 */
  calendarTodoOrder: CalendarTodoOrder;
  calendarUnfinishedFirst: boolean;
  /** 侧边栏置顶的根会话 ID */
  pinnedSessionIds: string[];
  /** 全部视图里会话 / Bot / 群聊的拖动顺序 */
  sidebarSectionOrder: SidebarSectionKind[];

  setSkin: (skin: SkinId) => void;
  setNavigationLayout: (layout: NavigationLayout) => void;
  setWakeEnabled: (v: boolean) => void;
  setWakeWord: (w: string) => void;
  setRunningFirst: (v: boolean) => void;
  setGroupSessionsByDate: (v: boolean) => void;
  setShowSessionPreviews: (v: boolean) => void;
  setDashboardSessionsMerged: (v: boolean) => void;
  setCalendarTodoOrder: (order: CalendarTodoOrder) => void;
  setCalendarUnfinishedFirst: (v: boolean) => void;
  togglePinnedSession: (id: string) => void;
  removePinnedSessions: (ids: readonly string[]) => void;
  moveSidebarSection: (source: SidebarSectionKind, target: SidebarSectionKind) => void;
}

export function normalizePinnedSessionIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0))];
}

export function migrateUIPreferences(persisted: unknown, version: number): Partial<UIState> {
  const preferences = (persisted ?? {}) as Partial<UIState>;
  const navigationLayout = storedNavigationLayout(preferences.navigationLayout, version);
  return {
    ...(preferences.skin !== undefined ? { skin: preferences.skin } : {}),
    ...(navigationLayout ? { navigationLayout } : {}),
    ...(preferences.wakeEnabled !== undefined ? { wakeEnabled: preferences.wakeEnabled } : {}),
    ...(preferences.wakeWord !== undefined ? { wakeWord: preferences.wakeWord } : {}),
    ...(preferences.runningFirst !== undefined ? { runningFirst: preferences.runningFirst } : {}),
    ...(version < UI_PREFERENCES_VERSION ? { groupSessionsByDate: true, showSessionPreviews: true } : {
      ...(typeof preferences.groupSessionsByDate === "boolean" ? { groupSessionsByDate: preferences.groupSessionsByDate } : {}),
      ...(typeof preferences.showSessionPreviews === "boolean" ? { showSessionPreviews: preferences.showSessionPreviews } : {}),
    }),
    ...(typeof preferences.dashboardSessionsMerged === "boolean" ? { dashboardSessionsMerged: preferences.dashboardSessionsMerged } : {}),
    ...(isCalendarTodoOrder(preferences.calendarTodoOrder) ? { calendarTodoOrder: preferences.calendarTodoOrder } : {}),
    ...(typeof preferences.calendarUnfinishedFirst === "boolean" ? { calendarUnfinishedFirst: preferences.calendarUnfinishedFirst } : {}),
    pinnedSessionIds: normalizePinnedSessionIds(preferences.pinnedSessionIds),
    ...(normalizeSidebarSectionOrder(preferences.sidebarSectionOrder)
      ? { sidebarSectionOrder: normalizeSidebarSectionOrder(preferences.sidebarSectionOrder)! }
      : {}),
    ...(version < 4 && isBrowserRuntime() ? { wakeEnabled: false } : {}),
  };
}

/** Browser shells have no background window to wake, so they start opted out. */
export function getDefaultWakeEnabled(browserRuntime = isBrowserRuntime()): boolean {
  return !browserRuntime;
}

export const useUIStore = create<UIState>()(
  persist(
    (set) => ({
      skin: "pearl",
      navigationLayout: DEFAULT_NAVIGATION_LAYOUT,
      searchShortcuts: { sessions: DEFAULT_SEARCH_SHORTCUT, messages: DEFAULT_SEARCH_SHORTCUT },
      setSearchShortcut: (area, shortcut) => set(state => ({
        searchShortcuts: { ...state.searchShortcuts, [area]: shortcut },
      })),
      wakeEnabled: getDefaultWakeEnabled(),
      wakeWord: DEFAULT_WAKE_WORD,
      runningFirst: false,
      groupSessionsByDate: true,
      showSessionPreviews: true,
      dashboardSessionsMerged: false,
      calendarTodoOrder: DEFAULT_CALENDAR_TODO_ORDER,
      calendarUnfinishedFirst: true,
      pinnedSessionIds: [],
      sidebarSectionOrder: [...DEFAULT_SIDEBAR_SECTION_ORDER],

      setSkin: (skin) => set({ skin }),
      setNavigationLayout: (navigationLayout) => set({ navigationLayout }),
      setWakeEnabled: (wakeEnabled) => set({ wakeEnabled }),
      setWakeWord: (wakeWord) => set({ wakeWord: wakeWord.trim() || DEFAULT_WAKE_WORD }),
      setRunningFirst: (runningFirst) => set({ runningFirst }),
      setGroupSessionsByDate: (groupSessionsByDate) => set({ groupSessionsByDate }),
      setShowSessionPreviews: (showSessionPreviews) => set({ showSessionPreviews }),
      setDashboardSessionsMerged: (dashboardSessionsMerged) => set({ dashboardSessionsMerged }),
      setCalendarTodoOrder: (calendarTodoOrder) => set({ calendarTodoOrder }),
      setCalendarUnfinishedFirst: (calendarUnfinishedFirst) => set({ calendarUnfinishedFirst }),
      togglePinnedSession: (id) => set((state) => ({
        pinnedSessionIds: state.pinnedSessionIds.includes(id)
          ? state.pinnedSessionIds.filter((sessionId) => sessionId !== id)
          : normalizePinnedSessionIds([...state.pinnedSessionIds, id]),
      })),
      removePinnedSessions: (ids) => set((state) => {
        const removedIds = new Set(ids);
        return {
          pinnedSessionIds: state.pinnedSessionIds.filter((id) => !removedIds.has(id)),
        };
      }),
      moveSidebarSection: (source, target) => set((state) => ({
        sidebarSectionOrder: moveSectionOrder(
          normalizeSidebarSectionOrder(state.sidebarSectionOrder) ?? [...DEFAULT_SIDEBAR_SECTION_ORDER],
          source,
          target,
        ),
      })),
    }),
    {
      name: desktopWorkspaceStorageKey("agent-ui-prefs"),
      version: UI_PREFERENCES_VERSION,
      migrate: migrateUIPreferences,
    },
  ),
);
