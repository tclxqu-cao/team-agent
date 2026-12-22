import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { groupSessionExecutionMessages } from "../../lib/session-execution/session-execution-trace";
import { restoreSessionHistoryPage, type SessionHistoryDetail } from "../../lib/session-history/session-history";
import EngineSwitchDivider from "./EngineSwitchDivider";

const legacy = "⟲ 已切换引擎 → opencode";
const target = { sessionId: "runtime:opencode:b", agentType: "opencode" };
const previous = { sessionId: "runtime:zcode:a", agentType: "zcode" };
const active = { sessionId: "runtime:codex:c", agentType: "codex" };

function renderDivider(content: string, segments?: SessionHistoryDetail["segments"], phase = "active") {
  const messages = restoreSessionHistoryPage({
    history: { delivery: "core", revision: "r" }, segments,
    messages: [{ role: "assistant", name: "__thread_switch__", content,
      historyId: `thread-switch:${phase}:${target.sessionId}` }],
  });
  const rows = groupSessionExecutionMessages(messages, false);
  expect(rows).toHaveLength(1);
  expect(rows[0].name).toBe("__thread_switch__");
  const html = renderToStaticMarkup(<EngineSwitchDivider id={rows[0].id} content={rows[0].content} />);
  expect(html.replace(/<[^>]+>/g, "")).toBe("");
  expect(html).not.toContain("已切换引擎");
  expect(html).not.toContain("title=");
  if (!html) return [];
  expect(html).toContain("lucide-arrow-right");
  return Array.from(html.matchAll(/data-agent-icon="([^"]+)"/g), match => match[1]);
}

describe("engine switch divider", () => {
  it("shows only the Agent icons and arrow for new and legacy history pages", () => {
    expect(renderDivider("zcode → opencode")).toEqual(["zcode", "opencode"]);
    expect(renderDivider(legacy, [previous, target])).toEqual(["zcode", "opencode"]);
    expect(renderDivider(legacy, [previous, target, active], "record")).toEqual(["zcode", "opencode"]);
  });

  it("identifies the active phase after a return and avoids guessing an ambiguous source", () => {
    const segments = [previous, target, active, target];
    expect(renderDivider(legacy, segments)).toEqual(["codex", "opencode"]);
    expect(renderDivider(legacy, [...segments, active], "record")).toEqual([]);
    expect(renderDivider(legacy)).toEqual([]);
  });

  it("preserves quoted switch text in actual messages", () => {
    const rows = restoreSessionHistoryPage({ messages: [
      { role: "user", content: legacy }, { role: "assistant", content: legacy },
    ] });
    expect(rows.map(row => row.content)).toEqual([legacy, legacy]);
  });
});
