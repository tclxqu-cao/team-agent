import { describe, expect, it, vi } from "vitest";
import type { CatalogSession } from "../../../../../core/src/domain/supervision/types";
import { readSessionCatalogPage, mergeCatalogSessions, mergeCatalogReceipts, refreshCatalogWindow, orderAllSessions } from "./all-sessions";
import { sessionCalendar } from "./session-list-display";
import { buildSessionTree } from "./session-tree";

const session = (id: string, agentType: CatalogSession["agentType"], status: CatalogSession["status"], updated = "2026-11-02T00:00:00Z"): CatalogSession => ({
  id, agentType, status, updated, title: id, cwd: `/work/${id}`, canResume: true,
});

describe("all Agent sessions", () => {
  it("groups by local calendar day across the year boundary, preserving branches and order", () => {
    const calendar = sessionCalendar(new Date(2026, 0, 1, 0, 10));
    const at = (id: string, date: string) => session(id, "codex", "idle", new Date(date).toISOString());
    const yesterday = at("yesterday", "2025-12-31T23:59:00");
    const today = at("today", "2026-01-01T00:01:00");
    const earlier = at("earlier", "2025-12-30T23:59:00");
    const child = { ...today, id: "child", parentSessionId: earlier.id };
    const groups = calendar.groupRows(buildSessionTree([earlier, yesterday, child, today]));
    expect(groups.map(([label, rows]) => [label, ...rows.map(row => row.session.id)])).toEqual([
      ["今天", "today"], ["昨天", "yesterday"], ["更早", "earlier"],
    ]);
    expect(groups[2][1][0].children[0].session.id).toBe("child");
    expect(calendar.time(today.updated, false)).toBe("00:01");
    expect(calendar.time(yesterday.updated, false)).toBe("昨天 23:59");
    expect(calendar.time(yesterday.updated, true)).toBe("23:59");
    expect(calendar.time(earlier.updated, true)).toBe("2025/12/30");
    expect(calendar.time("invalid", true)).toBe("");
    expect(calendar.groupRows(buildSessionTree([today]))).toHaveLength(1);
  });

  it("does not restart exhausted history on the next head poll", () => {
    const rows = [session("old", "codex", "idle")];
    const page = { data: [session("first", "codex", "idle")], nextCursor: "head", total: 2 };
    expect(refreshCatalogWindow({ rows, cursor: null, expanded: true }, page).cursor).toBeNull();
  });

  it("replaces an expired snapshot cursor so scrolling can continue", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("会话列表已更新，请刷新重新加载"))
      .mockResolvedValueOnce({ data: [session("fresh", "zcode", "idle")], nextCursor: "fresh.20", total: 60 });
    const result = await readSessionCatalogPage(read, new AbortController().signal, "expired.40");
    expect(read.mock.calls).toEqual([["expired.40"], []]);
    expect(result.nextCursor).toBe("fresh.20");
  });

  it("retains a new session over stale discovery until its authoritative row arrives", () => {
    const receipt = session("new", "codex", "running");
    const stale = [session("old", "codex", "idle")];
    expect(orderAllSessions(mergeCatalogReceipts(stale, [receipt], ""), [], []).map(row => row.id)).toEqual(["new", "old"]);
    const discovered = { ...receipt, title: "Server title", status: "completed" as const };
    expect(mergeCatalogReceipts([discovered], [receipt], "")).toEqual([discovered]);
    expect(mergeCatalogReceipts(stale, [receipt], "unrelated")).toEqual(stale);
  });

  it("refreshes the head without discarding older loaded rows or their snapshot cursor", () => {
    const rows = Array.from({ length: 40 }, (_, index) => session(`${index}`, "codex", "idle"));
    const newest = session("new", "codex", "running");
    const page = { data: [newest, { ...rows[0], title: "Updated" }], nextCursor: "new-head-cursor", total: 41 };
    const refreshed = refreshCatalogWindow({ rows, cursor: "old-history-cursor", expanded: true }, page);
    expect(refreshed.rows).toHaveLength(41);
    expect(refreshed.rows.find(row => row.id === "0")?.title).toBe("Updated");
    expect(refreshed.rows).toContainEqual(rows[39]);
    expect(refreshed.cursor).toBe("old-history-cursor");
    expect(refreshCatalogWindow({ rows, cursor: "old", expanded: false }, page)).toEqual({ rows: page.data, cursor: page.nextCursor });
  });
  it("puts running sessions before pinned idle ones and keeps recency within each group", () => {
    const rows = [session("pinned", "codex", "idle"), session("running-old", "opencode", "running", "2026-10-01"),
      session("running-new", "claude-code", "running"), session("idle", "customer-agent", "idle")];
    expect(orderAllSessions(rows, ["pinned"], []).map(row => row.id)).toEqual(["running-new", "running-old", "pinned", "idle"]);
    expect(rows[0].id).toBe("pinned");
    expect(orderAllSessions(rows, [], ["idle"])[0].id).toBe("idle");
  });

  it("loads only 20 summaries initially and requests the next page only on demand", async () => {
    const first = Array.from({ length: 20 }, (_, index) => session(`${index}`, "codex", "idle"));
    const second = Array.from({ length: 20 }, (_, index) => session(`${index + 20}`, "zcode", "idle"));
    const read = vi.fn().mockResolvedValueOnce({ data: first, nextCursor: "page2", total: 2367 })
      .mockResolvedValueOnce({ data: second, nextCursor: "page3", total: 2367 });
    const page = await readSessionCatalogPage(read, new AbortController().signal);
    expect(read.mock.calls).toEqual([[undefined]]);
    expect(page.data).toHaveLength(20);
    const next = await readSessionCatalogPage(read, new AbortController().signal, page.nextCursor!);
    expect(read.mock.calls).toEqual([[undefined], ["page2"]]);
    expect(mergeCatalogSessions(page.data, next.data)).toHaveLength(40);
  });

  it("deduplicates a boundary session and applies its latest summary", () => {
    const first = session("first", "codex", "idle");
    const other = session("other", "workbuddy", "idle");
    const updated = { ...first, status: "running" as const };
    expect(mergeCatalogSessions([first], [updated, other])).toEqual([updated, other]);
  });

  it("rejects repeated cursors instead of loading forever", async () => {
    const read = vi.fn().mockResolvedValue({ data: [], nextCursor: "repeat", total: 1 });
    await expect(readSessionCatalogPage(read, new AbortController().signal, "repeat")).rejects.toThrow("分页已失效");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not publish a late response from an obsolete refresh", async () => {
    const controller = new AbortController();
    const read = async () => { controller.abort(); return { data: [], nextCursor: null, total: 0 }; };
    await expect(readSessionCatalogPage(read, controller.signal)).rejects.toThrow();
  });

  it("does not issue a request after the page was hidden or its query was superseded", async () => {
    const controller = new AbortController();
    controller.abort();
    const read = vi.fn();
    await expect(readSessionCatalogPage(read, controller.signal)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
});
