import type { AgentApi, AgentType } from "../../../contracts/agent-api";
import type { ChatMessage, CronTask } from "../../stores/agentStore";

type LoopApi = Pick<AgentApi, "createSession" | "cronList" | "cronCreate" | "cronDelete" | "cronDeleteAll" | "cronPause" | "cronResume">;

interface LoopCommandContext {
  conversationApi?: LoopApi;
  cronTasks: CronTask[];
  sessionId: string | null;
  selectedProjectId?: string | null;
  composerAgentType: AgentType;
  workspacePath?: string | null;
  setCronTasks(tasks: CronTask[]): void;
  setSessionId(id: string): void;
  onSessionCreated?(id: string): void | Promise<void>;
  addMessage(message: ChatMessage): void;
  clearSubmittedComposer(): void;
}

/** Human-readable description of a cron/interval expression (browser-safe, no Node.js). */
function describeCron(cron: string): string {
  const cleaned = cron.trim().replace(/^每(?:隔)?/, '');
  const m = cleaned.match(/^(\d+(?:\.\d+)?)\s*(s|sec|秒|m|min|分钟?|h|hr|小时)$/i);
  if (m) {
    const n = parseFloat(m[1]);
    const u = m[2].toLowerCase();
    const ms = (u === 's' || u === 'sec' || u === '秒') ? n * 1000
      : (u === 'm' || u === 'min' || u === '分' || u === '分钟') ? n * 60_000
      : n * 3_600_000;
    if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `每 ${ms / 3_600_000} 小时`;
    if (ms >= 60_000 && ms % 60_000 === 0) return `每 ${ms / 60_000} 分钟`;
    return `每 ${ms / 1000} 秒`;
  }
  const [min, hour] = cron.trim().split(/\s+/);
  if (min === '0' && hour && hour !== '*' && !hour.includes('/') && !hour.includes(','))
    return `每天 ${hour.padStart(2, '0')}:00`;
  return `cron: ${cron}`;
}

const NATURAL_LOOP = /(?:每(?:隔)?|定时每)\s*(\d+(?:\.\d+)?)\s*(分钟|秒|小时|min|sec|h)\s*(.+)/is;
const LOOP_COMMAND = /^\/loop\b/i;

export function isLoopCommand(text: string): boolean {
  return LOOP_COMMAND.test(text) || NATURAL_LOOP.test(text);
}

/** Handles explicit and natural-language schedules before normal message submission. */
export async function runLoopCommand(userMsg: string, {
  conversationApi, cronTasks, sessionId, selectedProjectId, composerAgentType, workspacePath,
  setCronTasks, setSessionId, onSessionCreated, addMessage, clearSubmittedComposer,
}: LoopCommandContext): Promise<boolean> {
  // ── /loop command handling ─────────────────────────────────────────────
  if (LOOP_COMMAND.test(userMsg)) {
    const rest = userMsg.slice(5).trim();
    clearSubmittedComposer();
    addMessage({ id: crypto.randomUUID(), role: "user", content: userMsg, timestamp: Date.now() });

    // /loop stop — stop all
    if (/^stop$/i.test(rest)) {
      if (conversationApi) {
        await conversationApi.cronDeleteAll();
        setCronTasks([]);
        addMessage({ id: crypto.randomUUID(), role: "assistant", content: "✅ 所有定时任务已删除。", timestamp: Date.now() });
      }
      return true;
    }

    // /loop list / status — show list
    if (/^(?:list|status|查看|列表)$/i.test(rest) || rest === "") {
      if (conversationApi) {
        const list = await conversationApi.cronList();
        setCronTasks(list);
        const msg = list.length === 0
          ? "当前没有定时任务。"
          : list.map((t, i) =>
              `**${i + 1}.** \`${t.id.slice(0, 6)}\` · ${describeCron(t.cron)} · ${t.enabled ? "▶ 启用" : "⏸ 已暂停"}\n${t.prompt}`
            ).join("\n\n");
        addMessage({ id: crypto.randomUUID(), role: "assistant", content: msg, timestamp: Date.now() });
      }
      return true;
    }

    // /loop pause <id>
    const pauseMatch = rest.match(/^(?:pause|暂停)\s+(\S+)$/i);
    if (pauseMatch) {
      if (conversationApi) {
        const full = cronTasks.find(t => t.id.startsWith(pauseMatch[1]));
        const result = await conversationApi.cronPause(full?.id ?? pauseMatch[1]);
        if (result) {
          const updated = await conversationApi.cronList();
          setCronTasks(updated);
          addMessage({ id: crypto.randomUUID(), role: "assistant", content: `⏸ 定时任务 \`${result.id.slice(0, 6)}\` 已暂停。`, timestamp: Date.now() });
        } else {
          addMessage({ id: crypto.randomUUID(), role: "assistant", content: `未找到 ID 以 \`${pauseMatch[1]}\` 开头的定时任务。`, timestamp: Date.now() });
        }
      }
      return true;
    }

    // /loop resume <id>
    const resumeMatch = rest.match(/^(?:resume|恢复)\s+(\S+)$/i);
    if (resumeMatch) {
      if (conversationApi) {
        const full = cronTasks.find(t => t.id.startsWith(resumeMatch[1]));
        const result = await conversationApi.cronResume(full?.id ?? resumeMatch[1]);
        if (result) {
          const updated = await conversationApi.cronList();
          setCronTasks(updated);
          addMessage({ id: crypto.randomUUID(), role: "assistant", content: `▶ 定时任务 \`${result.id.slice(0, 6)}\` 已恢复。`, timestamp: Date.now() });
        } else {
          addMessage({ id: crypto.randomUUID(), role: "assistant", content: `未找到 ID 以 \`${resumeMatch[1]}\` 开头的定时任务。`, timestamp: Date.now() });
        }
      }
      return true;
    }

    // /loop delete <id>
    const deleteMatch = rest.match(/^(?:delete|del|删除|stop)\s+(\S+)$/i);
    if (deleteMatch) {
      if (conversationApi) {
        const full = cronTasks.find(t => t.id.startsWith(deleteMatch[1]));
        const ok = await conversationApi.cronDelete(full?.id ?? deleteMatch[1]);
        if (ok) {
          const updated = await conversationApi.cronList();
          setCronTasks(updated);
          addMessage({ id: crypto.randomUUID(), role: "assistant", content: `🗑 定时任务 \`${deleteMatch[1]}\` 已删除。`, timestamp: Date.now() });
        } else {
          addMessage({ id: crypto.randomUUID(), role: "assistant", content: `未找到 ID 以 \`${deleteMatch[1]}\` 开头的定时任务。`, timestamp: Date.now() });
        }
      }
      return true;
    }

    // /loop <interval|cron> <task> — create a new cron task
    const loopMatch = rest.match(/^(\S+)\s+(.+)$/s);
    if (loopMatch) {
      const cronExpr = loopMatch[1];
      const prompt = loopMatch[2].trim();
      if (conversationApi) {
        let targetSessionId = sessionId;
        if (!targetSessionId) {
          const created = await conversationApi.createSession(prompt.slice(0, 60) || "定时任务", selectedProjectId || undefined) as { id: string };
          targetSessionId = created.id;
          setSessionId(created.id);
          if (onSessionCreated) await onSessionCreated(created.id);
        }
        try {
          const result = await conversationApi.cronCreate(cronExpr, prompt, { sessionId: targetSessionId });
          const updated = await conversationApi.cronList();
          setCronTasks(updated);
          addMessage({
            id: crypto.randomUUID(), role: "assistant",
            content: `⏰ 定时任务已创建（ID: \`${result.id.slice(0, 6)}\`），${describeCron(cronExpr)}执行：${prompt}`,
            timestamp: Date.now(),
          });
        } catch (err) {
          addMessage({ id: crypto.randomUUID(), role: "assistant", content: `❌ 创建失败：${err instanceof Error ? err.message : String(err)}`, timestamp: Date.now() });
        }
      }
      return true;
    }

    // Unknown subcommand — show help
    addMessage({
      id: crypto.randomUUID(), role: "assistant",
      content: "**定时任务用法：**\n- `/loop <间隔/cron> <任务>` — 创建，如 `/loop 5m 检查系统状态` 或 `/loop 0 9 * * * 早报`\n- `/loop list` — 查看所有定时任务\n- `/loop pause <id>` — 暂停\n- `/loop resume <id>` — 恢复\n- `/loop delete <id>` — 删除\n- `/loop stop` — 删除全部\n\n间隔支持：`30s`、`5m`、`2h`；也支持 5 字段 cron 表达式。",
      timestamp: Date.now(),
    });
    return true;
  }

  // ── Natural language loop detection ────────────────────────────────────
  const nlLoopMatch = userMsg.match(NATURAL_LOOP);
  if (nlLoopMatch) {
    const intervalExpr = nlLoopMatch[1] + nlLoopMatch[2];
    const prompt = nlLoopMatch[3].trim();
    if (prompt && conversationApi) {
      let targetSessionId = sessionId;
      if (!targetSessionId) {
        const created = await conversationApi.createSession(
          prompt.slice(0, 60) || "定时任务",
          selectedProjectId || undefined,
          composerAgentType,
          composerAgentType !== "customer-agent" ? (workspacePath ?? undefined) : undefined,
        ) as { id: string };
        targetSessionId = created.id;
        setSessionId(created.id);
        if (onSessionCreated) await onSessionCreated(created.id);
      }
      try {
        const result = await conversationApi.cronCreate(intervalExpr, prompt, { sessionId: targetSessionId });
        const updated = await conversationApi.cronList();
        setCronTasks(updated);
        clearSubmittedComposer();
        addMessage({ id: crypto.randomUUID(), role: "user", content: userMsg, timestamp: Date.now() });
        addMessage({
          id: crypto.randomUUID(), role: "assistant",
          content: `⏰ 定时任务已创建（ID: \`${result.id.slice(0, 6)}\`），${describeCron(intervalExpr)}执行：${prompt}`,
          timestamp: Date.now(),
        });
      } catch (err) {
        addMessage({ id: crypto.randomUUID(), role: "assistant", content: `❌ 创建失败：${err instanceof Error ? err.message : String(err)}`, timestamp: Date.now() });
      }
      return true;
    }
  }
  // ──────────────────────────────────────────────────────────────────────
  return false;
}
