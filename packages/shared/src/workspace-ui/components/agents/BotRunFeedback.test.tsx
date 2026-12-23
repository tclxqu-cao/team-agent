import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { groupSessionExecutionMessages, sessionExecutionActivity } from "../../lib/session-execution/session-execution-trace";
import type { ChatMessage } from "../../stores/agentStore";
import CodexExecutionTrace from "../session-execution/CodexExecutionTrace";
import { BotCompactions, BotThinking } from "./BotRunFeedback";
import PersonalAgentAvatar from "./PersonalAgentAvatar";

const checkpoint = (id: string): ChatMessage => ({
  id: "context-compaction:" + id, timestamp: 1, role: "assistant", content: "摘要 " + id,
  isCompactionSummary: true,
});

describe("Bot run feedback", () => {
  it.each([true, false])("shows the service state independently of the thinking indicator (%s)", connected => {
    const html = renderToStaticMarkup(<BotThinking avatar={<PersonalAgentAvatar connected={connected} />}
      activity={{ kind: "pending" }} waitingForUser={false} />);
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-label="思考中"');
    expect(html).not.toContain(">思考中<");
    expect(html).toContain("personal-agent-thinking-spinner");
    expect(html).toContain(`data-connected="${connected}"`);
    expect(html).toContain(connected ? "已连接服务端" : "未连接服务端");
  });

  it("keeps one spinner through tools and compaction, then yields to questions or the answer", () => {
    const input: ChatMessage = { id: "input", role: "user", timestamp: 1, content: "查看会议安排" };
    const tool: ChatMessage = { id: "tool", role: "assistant", timestamp: 2, content: "",
      toolCalls: [{ id: "t1", name: "read_file", arguments: {}, result: "会议日程" }] };
    const answer: ChatMessage = { id: "answer", role: "assistant", timestamp: 3, content: "下午有评审",
      presentation: { agentMessagePhase: "final_answer" } };
    const render = (messages: ChatMessage[], running = true, waitingForUser = false) => {
      const grouped = groupSessionExecutionMessages(messages, running);
      return renderToStaticMarkup(<BotThinking avatar={null} waitingForUser={waitingForUser}
        activity={sessionExecutionActivity(grouped, running)} sendState={messages[0].sendState} />);
    };
    const working = [input, checkpoint("a"), tool, checkpoint("b")];
    expect(render([input])).toContain("思考中");
    expect(render(working).match(/思考中/g)).toHaveLength(1);
    expect(render(working, true, true)).toBe("");
    expect(render([...working, answer])).toBe("");
    expect(render(working, false)).toBe("");
    expect(render([{ ...input, sendState: "failed" }])).toBe("");
    expect(render([{ ...input, sendState: "unconfirmed" }])).toBe("");
  });

  it("keeps the badge on custom avatars and leaves settings previews unmarked", () => {
    const avatar = renderToStaticMarkup(<PersonalAgentAvatar src="/bot.png" connected />);
    expect(avatar).toContain("<img");
    expect(avatar).toContain('aria-label="已连接服务端"');
    expect(renderToStaticMarkup(<PersonalAgentAvatar />)).not.toContain("personal-agent-connection");
  });

  it("groups successive checkpoints under one expandable execution row with their original references", () => {
    const html = renderToStaticMarkup(<BotCompactions count={2}
      summaries={[checkpoint("a"), { ...checkpoint("b"), sourceOrdinals: [2] }]}
      entries={[{ ordinal: 2, messageId: "m2", pageToken: "page.2", preview: "第二条问题" }]}
      onSelect={vi.fn()} />);
    expect(html.match(/上下文已压缩/g)).toHaveLength(1);
    expect(html).toContain("2 次");
    expect(html).toContain("摘要 a");
    expect(html).toContain("摘要 b");
    expect(html).toContain("第二条问题");
    expect(html).not.toContain("compaction-banner__line");
    expect(renderToStaticMarkup(<BotCompactions count={0} />)).toBe("");
  });

  it("deduplicates live and saved Codex checkpoints in the inspector and suppresses them in Bot history", () => {
    const render = (botView?: "chat" | "execution") => renderToStaticMarkup(<CodexExecutionTrace
      botView={botView}
      trace={{ turnId: "turn-1", revision: "rev-1", historyItemKeys: [checkpoint("a").id, checkpoint("b").id],
        liveMessages: [checkpoint("b")] }}
      loadTrace={vi.fn()} loadToolResult={vi.fn()} renderContent={text => text}
      runtimeProgress={[]} nativeSubagents={{}}
    />);
    expect(render("execution")).toContain("2 次");
    expect(render("execution")).not.toContain("<details");
    expect(render("chat")).toBe("");
    expect(render()).toContain("已工作");
  });

  it.each([true, false])("omits the work clock from the Bot inspector (running=%s)", isRunning => {
    const html = renderToStaticMarkup(<CodexExecutionTrace botView="execution" isRunning={isRunning} durationMs={10_000}
      trace={{ turnId: "bot-turn", revision: "rev-1" }}
      loadTrace={vi.fn()} loadToolResult={vi.fn()} renderContent={text => text}
      runtimeProgress={[]} nativeSubagents={{}} />);
    expect(html).toContain("执行过程");
    expect(html).not.toContain("已工作");
  });
});
