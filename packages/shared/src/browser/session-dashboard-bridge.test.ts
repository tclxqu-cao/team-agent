import { afterEach, expect, it, vi } from "vitest";
import { SESSION_DASHBOARD_NAVIGATE } from "../contracts/session-dashboard-navigation.js";
import { postDashboardIntent, readSessionDashboardIntent } from "./session-dashboard-bridge.js";

afterEach(() => vi.unstubAllGlobals());

it("preserves an exact Bot conversation across the trusted frame bridge", () => {
  const source = {} as Window;
  const intent = { kind: "bots", sessionId: "personal-agent:older-conversation" };
  const event = { source, origin: "http://localhost", data: { type: SESSION_DASHBOARD_NAVIGATE, intent } };
  expect(readSessionDashboardIntent(event, event.origin, source)).toEqual(intent);
  expect(readSessionDashboardIntent({ ...event, source: {} as Window }, event.origin, source)).toBeNull();
  for (const sessionId of ["runtime:codex:original", "", "personal-agent:" + "x".repeat(200)]) {
    expect(readSessionDashboardIntent({ ...event, data: { ...event.data, intent: { ...intent, sessionId } } }, event.origin, source)).toBeNull();
  }
  expect(readSessionDashboardIntent({ ...event, data: { ...event.data, intent: { kind: "bots" } } }, event.origin, source)).toEqual({ kind: "bots" });
});

it("accepts bounded session/group navigation only from the current trusted frame and origin", () => {
  const source = {} as Window;
  const event = { source, origin: "http://localhost", data: { type: SESSION_DASHBOARD_NAVIGATE, intent: { kind: "session", session: { id: "codex:target", agentType: "codex", title: "接口任务", cwd: "/project" } } } };
  expect(readSessionDashboardIntent(event, event.origin, source)?.kind).toBe("session");
  expect(readSessionDashboardIntent({ ...event, source: {} as Window }, event.origin, source)).toBeNull();
  expect(readSessionDashboardIntent({ ...event, origin: "https://other" }, event.origin, source)).toBeNull();
  expect(readSessionDashboardIntent({ ...event, data: { ...event.data, intent: { kind: "group", groupId: "../../evil", title: "群" } } }, event.origin, source)).toBeNull();
  expect(readSessionDashboardIntent({ ...event, data: { ...event.data, intent: { kind: "agent", agentType: "unknown" } } }, event.origin, source)).toBeNull();
});

it("accepts bounded new-session navigation and rejects unknown or forged kinds", () => {
  const source = {} as Window;
  const event = { source, origin: "http://localhost", data: { type: SESSION_DASHBOARD_NAVIGATE, intent: { kind: "new-session" } } };
  expect(readSessionDashboardIntent(event, event.origin, source)).toEqual({ kind: "new-session" });
  const sessionList = { ...event, data: { ...event.data, intent: { kind: "session-list" } } };
  expect(readSessionDashboardIntent(sessionList, event.origin, source)).toEqual({ kind: "session-list" });
  expect(readSessionDashboardIntent(sessionList, event.origin, {} as Window)).toBeNull();
  expect(readSessionDashboardIntent({ ...event, data: { ...event.data, intent: { kind: "new-session", session: {} } } }, event.origin, source)).toEqual({ kind: "new-session" });
  expect(readSessionDashboardIntent({ ...event, data: { ...event.data, intent: { kind: "newSession" } } }, event.origin, source)).toBeNull();
  expect(readSessionDashboardIntent({ ...event, data: { ...event.data, intent: { kind: "shell", command: "rm -rf /" } } }, event.origin, source)).toBeNull();
  expect(readSessionDashboardIntent({ ...event, data: { ...event.data, intent: { kind: 1 } } }, event.origin, source)).toBeNull();
});

it("falls back to the exact session URL when the dashboard is opened on its own", () => {
  const page: { parent?: unknown } = {};
  page.parent = page;
  const assign = vi.fn();
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", { body: { dataset: {} } });
  vi.stubGlobal("location", { assign });

  postDashboardIntent({ kind: "session", session: { id: "runtime:agy:a&b", agentType: "agy", title: "目标会话", cwd: "/project" } });

  expect(assign).toHaveBeenCalledTimes(1);
  expect(assign).toHaveBeenCalledWith("?agent=agy&session=runtime%3Aagy%3Aa%26b");
  postDashboardIntent({ kind: "bots", sessionId: "personal-agent:older-conversation" });
  expect(assign).toHaveBeenLastCalledWith("/app/?view=bots&session=personal-agent%3Aolder-conversation");
});
