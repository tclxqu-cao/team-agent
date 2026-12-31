import WorkspaceTabLoading from "../../../console/WorkspaceTabLoading";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, CalendarClock, CalendarDays, Check, ChevronDown, ChevronLeft, ChevronRight,
  CircleDot, Inbox, ListTodo, RefreshCw, Repeat, X, Zap,
} from "lucide-react";
import {
  CALENDAR_SOURCES, CALENDAR_SOURCE_LABELS, localDateKey,
  type CalendarEntry, type CalendarOverview,
} from "@agent/core/browser";
import "../../styles/calendar.css";
import type { TodoCommand, TodoDetail } from "@agent/core";
import {
  buildCalendarMonth, CALENDAR_WEEKDAYS, calendarAgentOptions, calendarEntryIdentity, sortCalendarUndated,
  calendarEntryMatches, calendarUndatedIdentity, calendarUndatedMatches, calendarWeekdayIndex, hasCalendarExecution, isCalendarSchedule,
  CALENDAR_TODO_ORDERS, DEFAULT_CALENDAR_TODO_ORDER, isCalendarTodoOrder,
  type CalendarAgentOption, type CalendarDay, type CalendarTypeFilter,
} from "../../lib/calendar/calendar-view";
import { useUIStore } from "../../stores/uiStore";
import LiveViewSelect from "@agent/remote-desktop/ui/LiveViewSelect";
import SessionLoading from "../sessions/SessionLoading";
import TodoScheduleEditor from "./TodoScheduleEditor";

export type CalendarLoader = (from: string, to: string) => Promise<CalendarOverview>;
const TYPE_FILTERS = [["all", "全部"], ["scheduled", "定时任务"], ["todo", "待办"]] as const;
const todoTimeFormatter = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const preciseTimeFormatter = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3 });
const STATE_LABEL: Record<string, string> = {
  upcoming: "待执行", paused: "已暂停", completed: "已完成", failed: "失败",
  overdue: "已过期", pending: "待处理", "in-progress": "进行中", unscheduled: "未排期",
};
const POLL_MS = 30_000;

function timeLabel(ms: number): string {
  const d = new Date(ms);
  return `${`${d.getHours()}`.padStart(2, "0")}:${`${d.getMinutes()}`.padStart(2, "0")}`;
}

export function personalTodoCalendarTime({ task, schedule, reminders, executions }: TodoDetail): number | undefined {
  if (task.dueAt !== undefined) return task.dueAt;
  if (schedule?.enabled && schedule.nextFireAt !== null) return schedule.nextFireAt;
  if (task.status === "completed" && schedule?.trigger.kind === "once") return schedule.trigger.at;
  // A consumed trigger still has a calendar date in the execution history.
  const executionAt = schedule && executions.find(execution =>
    execution.scheduleId === schedule.id
    && (task.status === "completed" || execution.generation === schedule.generation)
  )?.scheduledAt;
  return executionAt ?? reminders.find(reminder => reminder.enabled && reminder.nextFireAt !== null)?.nextFireAt ?? undefined;
}

function KindIcon({ kind, size = 12 }: { kind: CalendarEntry["kind"]; size?: number }) {
  if (kind === "cron") return <Repeat size={size} aria-hidden="true" />;
  if (kind === "run") return <Zap size={size} aria-hidden="true" />;
  return <CircleDot size={size} aria-hidden="true" />;
}

function CalendarPeriod({ view, label, onShift }: { view: "month" | "week"; label: string; onShift: (delta: number) => void }) {
  const unit = view === "month" ? "个月" : "周";
  return (
    <div className={`cal-period cal-period-${view}`}>
      <button type="button" className="cal-nav-btn" aria-label={`上一${unit}`} onClick={() => onShift(-1)}><ChevronLeft size={17} /></button>
      <span className="cal-period-label">{label}</span>
      <button type="button" className="cal-nav-btn" aria-label={`下一${unit}`} onClick={() => onShift(1)}><ChevronRight size={17} /></button>
    </div>
  );
}

function CalendarDateButton({ cell, entries = [], today, selected, week, highlightTaskId, onSelect }: {
  cell: CalendarDay; entries?: CalendarEntry[]; today: boolean; selected: boolean; week?: boolean;
  highlightTaskId: string; onSelect: (key: string) => void;
}) {
  const { date, key, inMonth } = cell;
  const overdue = entries.some(entry => entry.state === "overdue");
  const todos = entries.filter(entry => !isCalendarSchedule(entry));
  const scheduled = entries.length - todos.length;
  const preview = todos.find(entry => entry.taskId === highlightTaskId)
    ?? todos.find(entry => entry.state !== "completed") ?? todos[0];
  const weekday = CALENDAR_WEEKDAYS[calendarWeekdayIndex(date)];
  const label = `${date.getMonth() + 1}月${date.getDate()}日 周${weekday}，${todos.length} 项待办，${scheduled} 次定时`;
  return (
    <button type="button" className={[
      "cal-cell", !inMonth && !week && "is-other", today && "is-today", selected && "is-selected", overdue && "has-overdue",
    ].filter(Boolean).join(" ")} data-date={key} aria-label={label} aria-pressed={selected}
      aria-current={today ? "date" : undefined} onClick={() => onSelect(key)}>
      {week && <span className={`cal-weekday${calendarWeekdayIndex(date) > 4 ? " is-weekend" : ""}`} aria-hidden="true">{weekday}</span>}
      <span className="cal-cell-date" aria-hidden="true">{date.getDate()}</span>
      <span className="cal-day-marks" aria-hidden="true">
        {preview && <span className="cal-day-todo" title={preview.title}>
          <span className="cal-todo-dot" />
          <span className={`cal-day-preview is-${preview.state}`}>{preview.title}</span>
        </span>}
        {scheduled > 0 && <span className="cal-schedule-dash" />}
      </span>
    </button>
  );
}

export function EntryRow({ entry, highlighted, next, onEditSchedule }: {
  entry: CalendarEntry; highlighted?: boolean; next?: boolean; onEditSchedule?: () => void;
}) {
  const { tone, label } = calendarEntryIdentity(entry);
  const time = entry.kind === "todo" ? entry.dueAt : entry.at;
  const missingRun = entry.kind === "cron" && entry.state === "overdue";
  const hasDetails = Boolean(entry.scheduleLabel || entry.recurring || entry.sessionTitle || entry.executedAt !== undefined
    || missingRun || entry.detail || entry.cwd || onEditSchedule);
  const stateLabel = next ? "下一次执行"
    : entry.kind === "reminder" && entry.state === "upcoming" ? "待提醒"
    : entry.kind === "due" && entry.state === "pending" ? "待办截止" : STATE_LABEL[entry.state];
  const headline = (
    <>
      <span className="cal-entry-time"><KindIcon kind={entry.kind} />{time === undefined ? "无截止" : timeLabel(time)}</span>
      <span className="cal-entry-main">
        <span className={`cal-entry-title${entry.state === "completed" ? " is-struck" : ""}`}>{entry.title}</span>
        <span className="cal-entry-meta">
          <span className="cal-entry-src">{label}</span>
          <span className={`cal-entry-state is-${entry.state}`}>{stateLabel}</span>
        </span>
      </span>
      {hasDetails && <ChevronDown size={14} className="cal-disclosure-chevron" aria-hidden="true" />}
    </>
  );
  return (
    <article className={`cal-entry is-${entry.state}${highlighted ? " is-highlight" : ""}${next ? " is-next" : ""}`}
      data-source={tone} data-task-id={entry.taskId}>
      {hasDetails ? (
        <details open={highlighted || undefined}>
          <summary className="cal-entry-top">{headline}</summary>
          <div className="cal-entry-extra">
            <div className="cal-entry-meta">
              {entry.scheduleLabel && <span className="cal-meta-pill"><CalendarClock size={11} />{entry.scheduleLabel}</span>}
              {entry.recurring && <span className="cal-meta-pill"><Repeat size={11} />循环</span>}
              {entry.sessionTitle && <span className="cal-meta-pill" title={entry.sessionTitle}><ListTodo size={11} />{entry.sessionTitle}</span>}
            </div>
            {entry.executedAt !== undefined && <p>执行时间 {new Date(entry.executedAt).toLocaleString("zh-CN", { hour12: false })}</p>}
            {missingRun && <p>计划时间已过，尚无执行结果。</p>}
            {entry.detail && <p>{entry.detail}</p>}
            {entry.cwd && <p className="cal-entry-cwd" title={entry.cwd}>{entry.cwd}</p>}
            {onEditSchedule && <button type="button" className="cal-nav-btn cal-edit-schedule" onClick={onEditSchedule}>编辑执行计划</button>}
          </div>
        </details>
      ) : <div className="cal-entry-top">{headline}</div>}
    </article>
  );
}

export default function CalendarView({ loadOverview, onClose, initialTaskId, focusKey = 0, spreadUndated = false }: {
  loadOverview: CalendarLoader;
  onClose?: () => void;
  initialTaskId?: string;
  focusKey?: number;
  spreadUndated?: boolean;
}) {
  const [undated, setUndated] = useState<TodoDetail[]>([]);
  const [completing, setCompleting] = useState("");
  const [highlightTaskId, setHighlightTaskId] = useState("");
  const [expandedTaskId, setExpandedTaskId] = useState("");
  const [editingSchedule, setEditingSchedule] = useState<(TodoDetail & { schedule: NonNullable<TodoDetail["schedule"]> }) | null>(null);
  const scheduleRequest = useRef(0);
  const api = typeof window === "undefined" ? undefined : window.agentApi;
  const now = Date.now();
  const todayKey = localDateKey(now);
  const [overview, setOverview] = useState<CalendarOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [selectedKey, setSelectedKey] = useState(todayKey);
  const [typeFilter, setTypeFilter] = useState<CalendarTypeFilter>("all");
  const [agentFilter, setAgentFilter] = useState<CalendarAgentOption | null>(null);
  const [mobileView, setMobileView] = useState<"week" | "month">("week");
  const [showUnscheduled, setShowUnscheduled] = useState(spreadUndated);
  const todoOrder = useUIStore(state => isCalendarTodoOrder(state.calendarTodoOrder) ? state.calendarTodoOrder : DEFAULT_CALENDAR_TODO_ORDER);
  const unfinishedFirst = useUIStore(state => state.calendarUnfinishedFirst !== false);
  const setTodoOrder = useUIStore(state => state.setCalendarTodoOrder);
  const setUnfinishedFirst = useUIStore(state => state.setCalendarUnfinishedFirst);
  const rangeRef = useRef({ from: "", to: "" });
  const loadVersionRef = useRef(0);
  const focusVersionRef = useRef(0);
  // 有日历时间的待办定位到对应日期，其余在“未安排”区高亮。
  const focusTask = useCallback(async (id: string) => {
    const version = ++focusVersionRef.current;
    setTypeFilter("all");
    setAgentFilter(null);
    setHighlightTaskId(id);
    try {
      const detail = api?.todoGet ? await api.todoGet(id) : undefined;
      if (version !== focusVersionRef.current) return;
      const at = detail && personalTodoCalendarTime(detail);
      if (at !== undefined) setSelectedKey(localDateKey(at));
      else setShowUnscheduled(true);
    } catch { if (version === focusVersionRef.current) setShowUnscheduled(true); }
  }, [api]);
  useEffect(() => {
    if (initialTaskId) void focusTask(initialTaskId);
    return () => { focusVersionRef.current++; };
  }, [initialTaskId, focusKey, focusTask]);

  const selectedDate = new Date(`${selectedKey}T00:00:00`);
  const year = selectedDate.getFullYear();
  const month = selectedDate.getMonth();
  const grid = useMemo(() => buildCalendarMonth(year, month), [year, month]);
  const weekIndex = Math.floor(grid.findIndex(cell => cell.key === selectedKey) / 7) * 7;
  const week = grid.slice(weekIndex, weekIndex + 7);
  const weekStart = week[0]!.date;
  const weekEnd = week[6]!.date;
  const weekLabel = weekStart.getMonth() === weekEnd.getMonth()
    ? `${weekStart.getMonth() + 1}月${weekStart.getDate()}–${weekEnd.getDate()}日`
    : `${weekStart.getMonth() + 1}月${weekStart.getDate()}日–${weekEnd.getMonth() + 1}月${weekEnd.getDate()}日`;
  const from = grid[0]!.key;
  const to = grid.at(-1)!.key;
  rangeRef.current = { from, to };

  const load = useCallback(async (mode: "initial" | "refresh") => {
    const version = ++loadVersionRef.current;
    const { from: f, to: t } = rangeRef.current;
    const isCurrent = () => version === loadVersionRef.current && f === rangeRef.current.from && t === rangeRef.current.to;
    if (mode === "initial") setLoading(true); else setRefreshing(true);
    try {
      const readTodos = window.agentApi?.todoList?.bind(window.agentApi);
      const loadPersonalTodos = async () => {
        if (!readTodos) return;
        const items: TodoDetail[] = [];
        let cursor: string | undefined;
        do {
          const page = await readTodos({ limit: 200, cursor });
          items.push(...page.items);
          cursor = page.cursor;
        } while (cursor && isCurrent());
        return items;
      };
      const [next, personal] = await Promise.all([loadOverview(f, t), loadPersonalTodos().catch(() => undefined)]);
      if (!isCurrent()) return;
      if (personal) setUndated(personal.filter(detail =>
        detail.task.status !== "cancelled" && personalTodoCalendarTime(detail) === undefined
      ));
      setOverview(next);
      setError("");
    } catch (err) {
      if (!isCurrent()) return;
      setError(err instanceof Error ? err.message : "日历加载失败");
    } finally {
      if (isCurrent()) { setLoading(false); setRefreshing(false); }
    }
  }, [loadOverview]);

  useEffect(() => {
    void load("initial");
    const timer = setInterval(() => { if (document.visibilityState === "visible") void load("refresh"); }, POLL_MS);
    const onVisible = () => { if (document.visibilityState === "visible") void load("refresh"); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      loadVersionRef.current++;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, from, to]);

  const agentKey = agentFilter?.key ?? "";
  const agents = useMemo(() => calendarAgentOptions(overview, undated, agentFilter), [overview, undated, agentFilter]);
  const matchingUndated = useMemo(() => {
    const filtered = undated.filter(detail => calendarUndatedMatches(detail, typeFilter, agentKey));
    return sortCalendarUndated(filtered, todoOrder, unfinishedFirst);
  }, [undated, typeFilter, agentKey, todoOrder, unfinishedFirst]);
  const dayEntries = useMemo(() => {
    const map = new Map<string, CalendarEntry[]>();
    if (!overview) return map;
    for (const [key, entries] of Object.entries(overview.days)) {
      const filtered = entries.filter(entry => calendarEntryMatches(entry, typeFilter, agentKey));
      if (filtered.length) map.set(key, filtered);
    }
    return map;
  }, [overview, typeFilter, agentKey]);

  const selectedEntries = dayEntries.get(selectedKey) ?? [];
  const pendingEntries = selectedEntries.filter(entry => entry.state !== "completed");
  const executedEntries = selectedEntries.filter(entry => entry.state === "completed" && hasCalendarExecution(entry));
  const completedEntries = selectedEntries.filter(entry => entry.state === "completed" && !hasCalendarExecution(entry));
  const nextExecution = pendingEntries.find(entry => entry.kind === "cron" && entry.state === "upcoming" && entry.at >= now);
  const loadingRange = loading && (overview?.from !== from || overview.to !== to);
  const selectedLabel = `${month + 1}月${selectedDate.getDate()}日 周${CALENDAR_WEEKDAYS[calendarWeekdayIndex(selectedDate)]}`;
  const sourceErrors = useMemo(() =>
    overview ? CALENDAR_SOURCES.filter(source => !overview.sources[source]?.ok).map(source => ({ source, error: overview.sources[source]?.error ?? "" })) : [],
    [overview]);

  const complete = async (detail: TodoDetail) => {
    setCompleting(detail.task.id);
    try {
      const updated = await api?.todoCommand?.({ type: "complete", taskId: detail.task.id, expectedVersion: detail.task.version }, crypto.randomUUID());
      if (updated) setUndated(current => current.map(item => item.task.id === updated.task.id ? updated : item));
      await load("refresh");
    }
    catch (error) { setError(error instanceof Error ? error.message : "待办更新失败"); }
    finally { setCompleting(""); }
  };
  const editSchedule = async (id: string) => {
    const request = ++scheduleRequest.current;
    try {
      const detail = await api?.todoGet?.(id);
      if (request === scheduleRequest.current && detail?.schedule) setEditingSchedule({ ...detail, schedule: detail.schedule });
    } catch (error) {
      if (request === scheduleRequest.current) setError(error instanceof Error ? error.message : "读取执行计划失败");
    }
  };
  const closeSchedule = () => {
    scheduleRequest.current++;
    setEditingSchedule(null);
  };
  const saveSchedule = async (command: Extract<TodoCommand, { type: "schedule" }>) => {
    if (!api?.todoCommand) throw new Error("当前服务不支持编辑待办");
    const updated = await api.todoCommand(command, crypto.randomUUID());
    closeSchedule();
    const at = updated.schedule?.nextFireAt;
    if (at != null) {
      setSelectedKey(localDateKey(at));
      setHighlightTaskId(updated.task.id);
      if (typeFilter === "todo") setTypeFilter("all");
      if (agentFilter && calendarUndatedIdentity(updated).key !== agentFilter.key) setAgentFilter(null);
    }
    await load("refresh");
  };

  const renderDate = (cell: CalendarDay, weekView = false) => (
    <CalendarDateButton key={cell.key} cell={cell} entries={dayEntries.get(cell.key)} today={cell.key === todayKey}
      selected={cell.key === selectedKey} week={weekView} highlightTaskId={highlightTaskId} onSelect={setSelectedKey} />
  );
  const renderEntry = (entry: CalendarEntry) => {
    const { taskId, scheduleRef } = entry;
    const canEdit = api?.todoGet && api.todoCommand && taskId && scheduleRef?.startsWith("agentroam:todo_execution_schedules:");
    return <EntryRow key={entry.id} entry={entry} highlighted={taskId === highlightTaskId} next={entry === nextExecution}
      onEditSchedule={canEdit ? () => void editSchedule(taskId) : undefined} />;
  };
  const renderHistory = (entries: CalendarEntry[], title: string) => entries.length > 0 && (
    <details key={`${selectedKey}:${title}`} className="cal-history" open={entries.some(entry => entry.taskId === highlightTaskId) || undefined}>
      <summary className="cal-fold-head"><span>{title}</span><ChevronDown size={14} className="cal-disclosure-chevron" aria-hidden="true" /></summary>
      <div className="cal-history-body">{entries.map(renderEntry)}</div>
    </details>
  );
  const orderByCompletion = todoOrder.startsWith("completed");
  const undatedSection = (typeFilter !== "scheduled" || matchingUndated.length > 0) && (
    <section className={spreadUndated ? "cal-unscheduled cal-unscheduled--spread" : "cal-unscheduled"}>
      <div className="cal-unscheduled-head">
        <button type="button" className="cal-fold-head" onClick={() => setShowUnscheduled(value => !value)} aria-expanded={showUnscheduled}>
          <ListTodo size={15} aria-hidden="true" />
          <span>{typeFilter === "scheduled" ? "无日期定时任务" : "无日期待办"}</span>
          <span className="cal-fold-count">{matchingUndated.length} 项</span>
          <ChevronDown size={14} className="cal-disclosure-chevron" aria-hidden="true" />
        </button>
        {(spreadUndated || showUnscheduled) && <div className="cal-undated-sort">
          <label className="cal-unfinished-first">
            <input type="checkbox" checked={unfinishedFirst} onChange={event => setUnfinishedFirst(event.target.checked)} />
            未完成优先
          </label>
          <LiveViewSelect label="无日期待办排序" title="排序" value={todoOrder} busy={false} disabled={false}
            onChange={value => { if (isCalendarTodoOrder(value)) setTodoOrder(value); }}>
            {Object.entries(CALENDAR_TODO_ORDERS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </LiveViewSelect>
        </div>}
      </div>
      {showUnscheduled && (
        <div className="cal-unscheduled-body">
          {matchingUndated.map(detail => {
            const { task, schedule, reminders } = detail;
            const expanded = expandedTaskId === task.id || highlightTaskId === task.id;
            const completed = task.status === "completed";
            const identity = calendarUndatedIdentity(detail);
            const stateLabel = task.status === "in_progress" ? "进行中" : task.status === "failed" ? "执行失败" : "";
            const hasCompletion = orderByCompletion && detail.completedAt !== undefined;
            const sortTime = hasCompletion ? detail.completedAt : task.createdAt;
            const timeKind = hasCompletion ? "完成" : !orderByCompletion || stateLabel ? "创建"
              : completed ? "完成时间未知 · 创建" : "未完成 · 创建";
            return (
              <div key={task.id} className={`cal-unsched-schedule${task.id === highlightTaskId ? " is-highlight" : ""}`} data-task-id={task.id}>
                <div className="cal-unsched-row">
                  {completed ? <Check size={14} className="cal-mark" role="img" aria-label="已完成" /> :
                    <button type="button" className="cal-nav-btn" aria-label={`完成 ${task.title}`} disabled={!!completing} onClick={() => void complete(detail)}><Check size={13} /></button>}
                  <button type="button" className={`cal-unsched-title${completed ? " is-struck" : ""}`} aria-expanded={expanded} onClick={() => {
                    setExpandedTaskId(expanded ? "" : task.id);
                    if (expanded && highlightTaskId === task.id) setHighlightTaskId("");
                  }}>{task.title}</button>
                </div>
                <p className="cal-undated-meta">
                  {identity.label}{stateLabel && ` · ${stateLabel}`}
                  {sortTime !== undefined && <>{` · ${timeKind} `}
                    <time dateTime={new Date(sortTime).toISOString()} title={preciseTimeFormatter.format(sortTime)}>
                      {todoTimeFormatter.format(sortTime)}
                    </time>
                  </>}
                </p>
                {expanded && <div className="cal-unsched-expand">
                  {task.description && <p>{task.description}</p>}
                  {schedule?.enabled && schedule.nextFireAt != null && <p>下次执行 {new Date(schedule.nextFireAt).toLocaleString("zh-CN", { hour12: false })}</p>}
                  {reminders.some(reminder => reminder.enabled) && <p>已设置提醒</p>}
                  {api?.todoCommand && schedule && !completed && (
                    <button type="button" className="cal-nav-btn cal-edit-schedule" onClick={() => setEditingSchedule({ ...detail, schedule })}>编辑执行计划</button>
                  )}
                </div>}
              </div>
            );
          })}
          {matchingUndated.length === 0 && (loading && !overview
            ? <SessionLoading className="cal-undated-status" label="正在加载无日期待办" />
            : <p className="cal-empty cal-undated-status">没有符合筛选的无日期待办</p>)}
        </div>
      )}
    </section>
  );
  const initialLoading = loading && !overview;
  return <>
    {initialLoading && <WorkspaceTabLoading tab="calendar" />}
    <div className={spreadUndated ? "cal-root cal-root--spread" : "cal-root"} data-mobile-view={mobileView} hidden={initialLoading}>
      <div className="cal-aurora" aria-hidden="true" />
      <header className="cal-header">
        <div className="cal-title">
          <span className="cal-title-icon"><CalendarDays size={20} aria-hidden="true" /></span>
          <h1>智能体日历</h1>
        </div>
        <nav className="cal-nav" aria-label="日历导航">
          <CalendarPeriod view="month" label={`${year}年${month + 1}月`}
            onShift={delta => setSelectedKey(localDateKey(new Date(year, month + delta, 1).getTime()))} />
          <CalendarPeriod view="week" label={weekLabel}
            onShift={delta => setSelectedKey(localDateKey(new Date(year, month, selectedDate.getDate() + delta * 7).getTime()))} />
          <button type="button" className="cal-nav-btn cal-today" aria-label="回到今天" onClick={() => setSelectedKey(todayKey)}>今天</button>
          <button type="button" className="cal-nav-btn cal-view-switch" onClick={() => setMobileView(current => current === "week" ? "month" : "week")}>
            {mobileView === "week" ? "月视图" : "周视图"}
          </button>
        </nav>
        <div className="cal-filters">
          <div className="cal-kind-seg" role="group" aria-label="按类型筛选">
            {TYPE_FILTERS.map(([value, label]) => (
              <button key={value} type="button" aria-pressed={typeFilter === value} onClick={() => setTypeFilter(value)}>{label}</button>
            ))}
          </div>
          <div className="cal-agent-filter">
            <LiveViewSelect label="按 Bot 和引擎筛选" title={agents.get(agentKey) ?? "全部执行方"} busy={false} disabled={false} value={agentKey}
              onChange={key => setAgentFilter(key ? { key, label: agents.get(key) ?? key } : null)}>
              <option value="">全部执行方</option>
              {[...agents].map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </LiveViewSelect>
          </div>
        </div>
        <div className="cal-header-actions">
          <button type="button" className={`cal-refresh ${refreshing ? "is-spinning" : ""}`} aria-label="刷新" title="刷新" onClick={() => void load("refresh")}><RefreshCw size={17} /></button>
          {onClose && <button type="button" className="cal-nav-btn" aria-label="返回聊天" title="返回聊天" onClick={onClose}><X size={17} /></button>}
        </div>
      </header>

      {sourceErrors.length > 0 && (
        <div className="cal-source-errors" role="status">
          {sourceErrors.map(({ source, error }) => (
            <span key={source} className="cal-source-error" data-source={source} title={error}><AlertTriangle size={12} />{CALENDAR_SOURCE_LABELS[source]} 读取异常</span>
          ))}
        </div>
      )}

      {error && <div className="cal-error" role="alert"><AlertTriangle size={16} />{error}<button type="button" onClick={() => void load("initial")}>重试</button></div>}

      <div className="cal-body">
        <div className="cal-grid-wrap" aria-label="月历" aria-busy={loadingRange}>
          <div className="cal-weekdays">{CALENDAR_WEEKDAYS.map((day, index) => <span key={day} className={index > 4 ? "is-weekend" : ""}>周{day}</span>)}</div>
          {loadingRange ? (
            <div className="cal-grid is-skeleton" aria-hidden="true">
              {grid.map(cell => <div key={cell.key} className="cal-cell"><span className="cal-skel-bar" /><span className="cal-skel-bar is-short" /></div>)}
            </div>
          ) : (
            <div className="cal-grid">{grid.map(cell => renderDate(cell))}</div>
          )}
          <div className="cal-legend">
            <span><i className="cal-schedule-dash" aria-hidden="true" />定时任务</span>
            <span><i className="cal-todo-dot" aria-hidden="true" />待办</span>
          </div>
        </div>

        <div className="cal-week-strip" role="group" aria-label="本周日期" aria-busy={loadingRange}>
          {week.map(cell => renderDate(cell, true))}
        </div>

        <aside className="cal-detail">
          <div className="cal-detail-head">
            <h2>{selectedLabel}</h2>
            {!loadingRange && <span className="cal-detail-n" aria-live="polite">{selectedEntries.length} 项</span>}
          </div>
          <div className="cal-detail-list">
            {loadingRange ? <SessionLoading label="正在加载日程" /> : <>
              {selectedEntries.length === 0 && <p className="cal-empty">
                {typeFilter !== "all" || agentKey ? "当天没有符合筛选的安排" : "这一天没有安排"}
              </p>}
              {pendingEntries.map(renderEntry)}
              {renderHistory(executedEntries, `已执行 ${executedEntries.length} 次`)}
              {renderHistory(completedEntries, `已完成 ${completedEntries.length} 项`)}
            </>}
            {!spreadUndated && undatedSection}
          </div>
        </aside>
      </div>
      {spreadUndated && undatedSection}

      {editingSchedule && <div className="cal-schedule-overlay">
        <div role="dialog" aria-modal="true" aria-labelledby="cal-schedule-title" className="cal-schedule-dialog">
          <h2 id="cal-schedule-title">{editingSchedule.task.title}</h2>
          <TodoScheduleEditor key={editingSchedule.task.id} detail={editingSchedule} onSave={saveSchedule} onClose={closeSchedule} />
        </div>
      </div>}
    </div>
  </>;
}
