import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import CalendarView, { EntryRow, personalTodoCalendarTime } from "./CalendarView";
import TodoScheduleEditor from "./TodoScheduleEditor";
import type { CalendarEntry, CalendarOverview } from "../../../../../core/src/domain/calendar/entities";
import type { TodoDetail, TodoExecutionSchedule } from "@agent/core";
import { buildCalendarMonth, calendarAgentOptions, calendarEntryMatches, calendarUndatedMatches, hasCalendarExecution, sortCalendarUndated } from "../../lib/calendar/calendar-view";

const empty: CalendarOverview = {
  from: "2026-11-01", to: "2026-12-06", generatedAt: 0,
  days: {}, unscheduled: [], unscheduledSchedules: [],
  sources: {
    "customer-agent": { ok: true, entries: 0, todos: 0 }, codex: { ok: true, entries: 0, todos: 0 },
    claude: { ok: true, entries: 0, todos: 0 }, workbuddy: { ok: true, entries: 0, todos: 0 },
    zcode: { ok: true, entries: 0, todos: 0 }, opencode: { ok: true, entries: 0, todos: 0 },
    deepseek: { ok: true, entries: 0, todos: 0 },
  },
};

describe("CalendarView", () => {
  it("labels and colors scheduled Todos by the assigned Agent, with the source as fallback", () => {
    const entry = { id: "schedule", kind: "cron", state: "upcoming", source: "customer-agent", at: 0, title: "调研" } as const;
    const render = (executionAgentType?: string) => renderToStaticMarkup(createElement(EntryRow, {
      entry: { ...entry, executionAgentType },
    }));
    expect(render("codex")).toContain('class="cal-entry-src">Codex</span>');
    expect(render("zcode")).toContain('class="cal-entry-src">ZCode</span>');
    expect(render("zcode")).toContain('data-source="zcode"');
    expect(render("claude-code")).toContain('data-source="claude"');
    expect(render()).toContain('class="cal-entry-src">AgentRoam</span>');
  });

  it("separates each Bot and engine pair from direct runs of the same engine", () => {
    const first = { id: "one", kind: "cron", state: "upcoming", source: "customer-agent", at: 0, title: "日报",
      executionBotName: "小管家", executionBotId: "a", executionAgentType: "codex" } as const;
    const second = { ...first, id: "two", executionBotName: "情报员", executionBotId: "b" };
    const switched = { ...first, id: "three", executionAgentType: "opencode" };
    const native = { ...first, executionBotId: undefined, executionBotName: undefined };
    const rows = [first, second, switched, native];
    const options = calendarAgentOptions({ ...empty, days: { "2026-12-14": rows } }, [], null);
    expect(options.get("bot:a:codex")).toBe("小管家 · Codex");
    expect(options.get("bot:a:opencode")).toBe("小管家 · OpenCode");
    expect(options.get("bot:b:codex")).toBe("情报员 · Codex");
    expect(rows.filter(row => calendarEntryMatches(row, "scheduled", "bot:a:codex"))).toEqual([first]);
    expect(rows.filter(row => calendarEntryMatches(row, "scheduled", "codex"))).toEqual([native]);
    expect(renderToStaticMarkup(createElement(EntryRow, { entry: switched }))).toContain("小管家 · OpenCode");
  });

  it("allows editing the time without turning a Bot schedule into a project dispatch", () => {
    const detail = { task: { id: "task", version: 1 }, schedule: { enabled: true, timeZone: "Asia/Shanghai",
      trigger: { kind: "cron", expression: "0 8 * * *" }, target: { agentType: "customer-agent", botId: "daily", botName: "日报" } } } as TodoDetail & { schedule: TodoExecutionSchedule };
    const html = renderToStaticMarkup(createElement(TodoScheduleEditor, { detail, onClose: () => {}, onSave: async () => {} }));
    expect(html).toContain("日报 · Customer Agent");
    expect(html).toContain("0 8 * * *");
    expect(html).not.toContain("<select");
  });

  it("provides a return-to-chat action only when hosted as a desktop pane", () => {
    const html = renderToStaticMarkup(createElement(CalendarView, { loadOverview: async () => empty, onClose: () => {} }));
    expect(html).toContain('aria-label="返回聊天"');
    const standalone = renderToStaticMarkup(createElement(CalendarView, { loadOverview: async () => empty }));
    expect(standalone).not.toContain('aria-label="返回聊天"');
  });
  it("puts the desktop sorting control below the calendar and its date detail", () => {
    const html = renderToStaticMarkup(createElement(CalendarView, { spreadUndated: true, loadOverview: async () => empty }));
    expect(html).toMatch(/<\/aside><\/div><section class="cal-unscheduled cal-unscheduled--spread"/);
    expect(html).toContain('aria-label="无日期待办排序"');
    expect(html).toContain("未完成优先");
    expect(html).toContain('<input type="checkbox" checked=""/>');
    expect(html).toContain('<option value="created-desc" selected="">');
    for (const order of ["created-desc", "created-asc", "completed-desc", "completed-asc"]) {
      expect(html).toContain(`value="${order}"`);
    }
  });
  it("keeps todos and scheduled tasks inside the calendar without notification controls", () => {
    const html = renderToStaticMarkup(createElement(CalendarView, { loadOverview: async () => empty }));
    expect(html).toContain("无日期待办");
    expect(html).toContain("定时任务");
    expect(html).not.toContain("cal-stats");
    expect(html).toContain('aria-label="按类型筛选"');
    expect(html).not.toContain("未排期任务");
    expect(html).not.toContain("通知");
    expect(html).not.toContain("todo-notifications");
    expect(html).not.toContain("创建 / 管理待办");
    expect(html).not.toContain("管理待办");
    expect(html).not.toContain("我的待办");
  });
  it("shows only the full tab loader while the initial calendar and todos are pending", () => {
    const html = renderToStaticMarkup(createElement(CalendarView, { loadOverview: async () => empty }));
    expect(html).toContain('class="workspace-tab-loading" role="status"');
    expect(html).toContain("正在读取日程与待办");
    expect(html).toMatch(/class="cal-root"[^>]* hidden=""/);
    expect(html).toContain("智能体日历");
    expect(html).toContain("全部执行方");
    expect(html.match(/aria-label="按 Bot 和引擎筛选"/g)).toHaveLength(1);
    expect(html).toContain("AgentRoam");
    expect(html).toContain("Claude Code");
    expect(html).toContain("DeepSeek");
    expect(html).toContain("cal-grid is-skeleton");
    expect(html).toContain("无日期待办");
    expect(html).toContain("月视图");
    expect(html).not.toContain("cal-source-chip");
  });
});

describe("calendar layout and filtering", () => {
  const scheduled: CalendarEntry = {
    id: "schedule", kind: "cron", source: "customer-agent", executionAgentType: "zcode",
    state: "upcoming", title: "自动检查", at: 0,
  };

  it("intersects the displayed Agent with the task type, excluding old session plans", () => {
    expect(calendarEntryMatches(scheduled, "scheduled", "zcode")).toBe(true);
    expect(calendarEntryMatches(scheduled, "scheduled", "customer-agent")).toBe(false);
    expect(calendarEntryMatches(scheduled, "todo", "zcode")).toBe(false);
    expect(calendarEntryMatches({ ...scheduled, kind: "run", state: "completed" }, "scheduled", "zcode")).toBe(true);
    expect(calendarEntryMatches({ ...scheduled, kind: "reminder", executionAgentType: undefined }, "todo", "customer-agent")).toBe(true);
    expect(calendarEntryMatches({ ...scheduled, kind: "due" }, "scheduled", "")).toBe(false);
    expect(calendarEntryMatches({ ...scheduled, kind: "todo" }, "all", "")).toBe(false);
    expect(calendarEntryMatches({ ...scheduled, executionAgentType: "claude-code" }, "all", "claude")).toBe(true);
  });

  it("includes additional assigned Agents and keeps the selection across date ranges", () => {
    const qoderEntry = { ...scheduled, executionAgentType: "qoder" };
    const allAgents = calendarAgentOptions({ ...empty, days: { "2026-12-14": [scheduled, qoderEntry] } }, [], null);
    expect(allAgents.get("zcode")).toBe("ZCode");
    expect(allAgents.get("qoder")).toBe("Qoder");
    expect(calendarAgentOptions(empty, [], { key: "qoder", label: "Qoder" }).get("qoder")).toBe("Qoder");
  });

  it("recognizes reconciled executions without counting manually completed plans as runs", () => {
    const completed: CalendarEntry = { ...scheduled, state: "completed" };
    expect(hasCalendarExecution(completed)).toBe(false);
    expect(hasCalendarExecution({ ...completed, executedAt: 0 })).toBe(true);
    expect(hasCalendarExecution({ ...completed, kind: "run" })).toBe(true);
  });

  it("builds whole weeks with distinct local dates, including adjacent month and year dates", () => {
    const december = buildCalendarMonth(2026, 11);
    expect(december).toHaveLength(35);
    expect(december[0]?.key).toBe("2026-11-30");
    expect(december.at(-1)?.key).toBe("2027-01-03");
    expect(new Set(december.map(day => day.key)).size).toBe(35);
    const november = buildCalendarMonth(2026, 10);
    expect(november).toHaveLength(42);
    expect(november.at(-1)?.key).toBe("2026-12-06");
    expect(new Set(november.map(day => day.key)).size).toBe(42);
  });
});

describe("personal todo calendar time", () => {
  const scheduledAt = Date.parse("2026-11-18T23:00:00+08:00");
  const undated: TodoDetail = {
    task: {
      id: "task", ownerId: "owner", title: "调研", description: "", kind: "normal", status: "pending",
      version: 1, controlRevision: 0, createdAt: 0, updatedAt: 0,
    },
    reminders: [], links: [], executions: [],
  };
  const schedule: TodoExecutionSchedule = {
    id: "schedule", ownerId: "owner", taskId: "task", enabled: true, nextFireAt: scheduledAt, generation: 1,
    timeZone: "Asia/Shanghai", trigger: { kind: "once", at: scheduledAt },
    target: { agentType: "zcode", cwd: "/workspace", permissionMode: "default" },
  };
  const scheduled: TodoDetail = { ...undated, task: { ...undated.task, kind: "scheduled" }, schedule };

  it("filters undated tasks by their type and assigned Agent", () => {
    expect(calendarUndatedMatches(undated, "todo", "customer-agent")).toBe(true);
    expect(calendarUndatedMatches(undated, "all", "zcode")).toBe(false);
    expect(calendarUndatedMatches(scheduled, "scheduled", "zcode")).toBe(true);
    expect(calendarUndatedMatches(scheduled, "todo", "")).toBe(false);
  });

  it("sorts both timestamps in either direction and keeps missing completion times last", () => {
    const make = (id: string, createdAt: number, completedAt?: number): TodoDetail => ({
      ...undated,
      task: { ...undated.task, id, createdAt, updatedAt: 1000, status: completedAt === undefined ? "pending" : "completed" },
      completedAt,
    });
    const rows = [make("older", 0, 40), make("pending", 10), make("newer", 20, 30)];
    const ids = (order: Parameters<typeof sortCalendarUndated>[1]) => sortCalendarUndated(rows, order).map(row => row.task.id);
    expect(ids("created-desc")).toEqual(["newer", "pending", "older"]);
    expect(ids("created-asc")).toEqual(["older", "pending", "newer"]);
    expect(ids("completed-desc")).toEqual(["older", "newer", "pending"]);
    expect(ids("completed-asc")).toEqual(["newer", "older", "pending"]);
    expect(rows.map(row => row.task.id)).toEqual(["older", "pending", "newer"]);
  });

  it("reverses same-minute completions, exact ties and the trailing pending group independently", () => {
    const make = (id: string, createdAt: number, completedAt?: number): TodoDetail => ({
      ...undated, completedAt,
      task: { ...undated.task, id, createdAt, status: completedAt === undefined ? "pending" : "completed" },
    });
    const rows = [
      make("p2", 20), make("b", 10, 2001), make("a", 10, 2001),
      make("p1", 10), make("d", 5, 2002), make("c", 20, 2001),
    ];
    expect(sortCalendarUndated(rows, "completed-asc").map(row => row.task.id))
      .toEqual(["a", "b", "c", "d", "p1", "p2"]);
    expect(sortCalendarUndated(rows, "completed-desc").map(row => row.task.id))
      .toEqual(["d", "c", "b", "a", "p2", "p1"]);
  });

  it("can put all unfinished statuses before completed tasks without dropping or reversing either group", () => {
    const make = (id: string, status: TodoDetail["task"]["status"], createdAt: number, completedAt?: number): TodoDetail => ({
      ...undated, completedAt, task: { ...undated.task, id, status, createdAt },
    });
    const rows = [
      make("a", "completed", 1, 60), make("b", "in_progress", 2), make("c", "failed", 3),
      make("d", "completed", 4, 50), make("e", "pending", 5), make("f", "completed", 6),
    ];
    const ids = (order: Parameters<typeof sortCalendarUndated>[1]) =>
      sortCalendarUndated(rows, order, true).map(row => row.task.id).join("");
    expect(ids("created-asc")).toBe("bceadf");
    expect(ids("created-desc")).toBe("ecbfda");
    expect(ids("completed-asc")).toBe("bcedaf");
    expect(ids("completed-desc")).toBe("ecbadf");
  });

  it("places an executable todo on the scheduled date even without a due date", () => {
    expect(personalTodoCalendarTime(scheduled)).toBe(scheduledAt);
    expect(personalTodoCalendarTime(undated)).toBeUndefined();
    const dueAt = scheduledAt + 3600000;
    expect(personalTodoCalendarTime({ ...scheduled, task: { ...scheduled.task, dueAt } })).toBe(dueAt);
  });

  it("keeps a fired one-time todo on its execution date and ignores obsolete plans", () => {
    const fired: TodoDetail = {
      ...scheduled,
      schedule: { ...schedule, enabled: false, nextFireAt: null },
      executions: [{
        id: "execution", ownerId: "owner", taskId: "task", scheduleId: schedule.id,
        generation: 1, scheduledAt, controlRevision: 0, status: "running", target: schedule.target,
      }],
    };
    expect(personalTodoCalendarTime(fired)).toBe(scheduledAt);
    expect(personalTodoCalendarTime({ ...fired, executions: [] })).toBeUndefined();
    expect(personalTodoCalendarTime({ ...fired, schedule: { ...schedule, enabled: false, nextFireAt: null, generation: 2 } })).toBeUndefined();
  });

  it("keeps the intended date when a scheduled todo is completed before it fires", () => {
    const completed: TodoDetail = {
      ...scheduled,
      task: { ...scheduled.task, status: "completed" },
      schedule: { ...schedule, enabled: false, nextFireAt: null, generation: 2 },
    };
    expect(personalTodoCalendarTime(completed)).toBe(scheduledAt);
    expect(personalTodoCalendarTime({ ...undated, task: { ...undated.task, status: "completed" } })).toBeUndefined();
  });
});
