import type { TodoDetail } from "@agent/core";
import {
  isNativeAgentType,
  CALENDAR_SOURCES,
  CALENDAR_SOURCE_LABELS,
  localDateKey,
  type CalendarEntry,
  type CalendarOverview,
} from "@agent/core/browser";
import { AGENT_LABELS } from "../agents/agent-catalog";

export type CalendarTypeFilter = "all" | "scheduled" | "todo";
export type CalendarTodoOrder = "created-desc" | "created-asc" | "completed-desc" | "completed-asc";
export type CalendarAgentOption = { key: string; label: string };
export type CalendarDay = { date: Date; key: string; inMonth: boolean };

export const CALENDAR_WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"] as const;
export const calendarWeekdayIndex = (date: Date) => (date.getDay() + 6) % 7;

/** A Monday-first grid covering the month with whole weeks. */
export function buildCalendarMonth(year: number, month: number): CalendarDay[] {
  const leading = calendarWeekdayIndex(new Date(year, month, 1));
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const cellCount = Math.ceil((leading + daysInMonth) / 7) * 7;
  return Array.from({ length: cellCount }, (_, index) => {
    const date = new Date(year, month, index - leading + 1);
    return { date, key: localDateKey(date.getTime()), inMonth: date.getMonth() === month };
  });
}

export function calendarEntryIdentity({ source, executionAgentType }: Pick<CalendarEntry, "source" | "executionAgentType">) {
  if (!executionAgentType || executionAgentType === "customer-agent") {
    return { key: source, tone: source, label: CALENDAR_SOURCE_LABELS[source] };
  }
  if (!isNativeAgentType(executionAgentType)) {
    return { key: executionAgentType, tone: source, label: executionAgentType };
  }
  const tone = executionAgentType === "claude-code" ? "claude"
    : executionAgentType === "deepseek-harness" ? "deepseek" : executionAgentType;
  return { key: tone, tone, label: AGENT_LABELS[executionAgentType] };
}

export function isCalendarSchedule(entry: CalendarEntry): boolean {
  return entry.kind === "cron" || entry.kind === "run";
}

export function hasCalendarExecution(entry: CalendarEntry): boolean {
  // Reconciliation leaves the occurrence kind in place and attaches the run time.
  return entry.kind === "run" || (entry.kind === "cron" && entry.executedAt !== undefined);
}

export function calendarEntryMatches(entry: CalendarEntry, type: CalendarTypeFilter, agentKey: string): boolean {
  // Session plan items can still appear in historical responses.
  if (entry.kind === "todo") return false;
  const entryType = isCalendarSchedule(entry) ? "scheduled" : "todo";
  return (type === "all" || type === entryType) && (!agentKey || calendarEntryIdentity(entry).key === agentKey);
}

export function calendarUndatedIdentity(detail: TodoDetail) {
  return calendarEntryIdentity({ source: "customer-agent", executionAgentType: detail.schedule?.target.agentType });
}

export function calendarUndatedMatches(detail: TodoDetail, type: CalendarTypeFilter, agentKey: string): boolean {
  const taskType = detail.task.kind === "scheduled" ? "scheduled" : "todo";
  return (type === "all" || type === taskType) && (!agentKey || calendarUndatedIdentity(detail).key === agentKey);
}

export function sortCalendarUndated(details: TodoDetail[], order: CalendarTodoOrder): TodoDetail[] {
  const byCompletion = order.startsWith("completed");
  const direction = order.endsWith("asc") ? 1 : -1;
  return [...details].sort((a, b) => {
    const aTime = byCompletion ? a.completedAt : a.task.createdAt;
    const bTime = byCompletion ? b.completedAt : b.task.createdAt;
    if (aTime === undefined || bTime === undefined) {
      if (aTime !== bTime) return aTime === undefined ? 1 : -1;
    } else if (aTime !== bTime) {
      return direction * (aTime - bTime);
    }
    return b.task.createdAt - a.task.createdAt || b.task.id.localeCompare(a.task.id);
  });
}

export function calendarAgentOptions(
  overview: CalendarOverview | null,
  undated: readonly TodoDetail[],
  selected: CalendarAgentOption | null,
): Map<string, string> {
  const options = new Map<string, string>(CALENDAR_SOURCES.map(source => [source, CALENDAR_SOURCE_LABELS[source]]));
  const add = ({ key, label }: CalendarAgentOption) => {
    if (!options.has(key)) options.set(key, label);
  };
  for (const entries of Object.values(overview?.days ?? {})) {
    for (const entry of entries) if (entry.kind !== "todo") add(calendarEntryIdentity(entry));
  }
  for (const detail of undated) add(calendarUndatedIdentity(detail));
  if (selected) add(selected);
  return options;
}
