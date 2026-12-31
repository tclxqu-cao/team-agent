import type { ChatMessage, CronTask } from "../../stores/agentStore";
import { useConversationApi } from "../../lib/connection/ConversationApiContext";

interface CronTaskPanelProps {
  cronTasks: CronTask[];
  setCronTasks(tasks: CronTask[]): void;
  addMessage(message: ChatMessage): void;
}

export function CronTaskPanel({ cronTasks, setCronTasks, addMessage }: CronTaskPanelProps) {
  const conversationApi = useConversationApi();
  if (!cronTasks.length) return null;
  return (
    <div style={{
      marginBottom: 10,
      borderRadius: 10,
      background: "var(--bg-surface)",
      border: "1px solid rgba(251,191,36,0.25)",
      overflow: "hidden",
    }}>
      {/* Header */}
      <div style={{
        display: "flex", alignItems: "center", gap: 6,
        padding: "6px 12px",
        borderBottom: "1px solid rgba(251,191,36,0.15)",
        background: "rgba(251,191,36,0.06)",
      }}>
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#d97706" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
        </svg>
        <span style={{ fontSize: 10, fontWeight: 700, color: "#d97706", textTransform: "uppercase" as const, letterSpacing: "0.07em", flex: 1 }}>定时任务</span>
        <button
          onClick={async () => {
            if (conversationApi) {
              await conversationApi.cronDeleteAll();
              setCronTasks([]);
              addMessage({ id: crypto.randomUUID(), role: "assistant", content: "✅ 所有定时任务已删除。", timestamp: Date.now() });
            }
          }}
          title="删除全部"
          style={{ background: "none", border: "1px solid rgba(251,191,36,0.35)", borderRadius: 6, color: "#d97706", cursor: "pointer", padding: "1px 7px", fontSize: 10 }}
        >
          全部删除
        </button>
      </div>
      {/* Cron task rows */}
      {cronTasks.map((task) => (
        <div key={task.id} style={{
          display: "flex", alignItems: "center", gap: 8,
          padding: "7px 12px",
          borderBottom: "1px solid var(--border-subtle)",
          opacity: task.enabled ? 1 : 0.7,
        }}>
          {/* Status dot */}
          <div style={{
            width: 7, height: 7, borderRadius: "50%", flexShrink: 0,
            background: task.enabled ? "#22c55e" : "#9ca3af",
            boxShadow: task.enabled ? "0 0 5px rgba(34,197,94,0.55)" : "none",
            animation: task.enabled ? "pulse 2s ease-in-out infinite" : "none",
          }} />
          {/* Cron badge */}
          <span style={{
            fontSize: 10, fontWeight: 700, color: "#d97706",
            background: "rgba(251,191,36,0.12)",
            border: "1px solid rgba(251,191,36,0.25)",
            borderRadius: 6, padding: "1px 6px", flexShrink: 0,
            fontFamily: "var(--font-mono)",
          }}>
            {task.cron}
          </span>
          {/* Prompt text */}
          <span style={{ fontSize: 12, color: "var(--text-primary)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {task.label || task.prompt}
          </span>
          {/* ID */}
          <span style={{ fontSize: 10, color: "var(--text-muted)", fontFamily: "var(--font-mono)", flexShrink: 0 }}>
            {task.id.slice(0, 6)}
          </span>
          {/* Actions */}
          <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
            {/* Pause / Resume */}
            {task.enabled ? (
              <button
                title="暂停"
                onClick={async () => {
                  if (conversationApi) {
                    await conversationApi.cronPause(task.id);
                    const updated = await conversationApi.cronList();
                    setCronTasks(updated);
                  }
                }}
                style={{ background: "none", border: "1px solid var(--border-default)", borderRadius: 6, color: "var(--text-muted)", cursor: "pointer", padding: "2px 7px", fontSize: 11 }}
                onMouseEnter={e => { (e.currentTarget as HTMLButtonElement).style.borderColor = "#d97706"; (e.currentTarget as HTMLButtonElement).style.color = "#d97706"; }}
                onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.borderColor = "var(--border-default)"; (e.currentTarget as HTMLButtonElement).style.color = "var(--text-muted)"; }}
              >
                ⏸
              </button>
            ) : (
              <button
                title="恢复"
                onClick={async () => {
                  if (conversationApi) {
                    await conversationApi.cronResume(task.id);
                    const updated = await conversationApi.cronList();
                    setCronTasks(updated);
                  }
                }}
                style={{ background: "none", border: "1px solid var(--border-default)", borderRadius: 6, color: "var(--text-muted)", cursor: "pointer", padding: "2px 7px", fontSize: 11 }}
                onMouseEnter={e => { (e.currentTarget as HTMLButtonElement).style.borderColor = "#22c55e"; (e.currentTarget as HTMLButtonElement).style.color = "#22c55e"; }}
                onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.borderColor = "var(--border-default)"; (e.currentTarget as HTMLButtonElement).style.color = "var(--text-muted)"; }}
              >
                ▶
              </button>
            )}
            {/* Delete */}
            <button
              title="删除"
              onClick={async () => {
                if (conversationApi) {
                  await conversationApi.cronDelete(task.id);
                  const updated = await conversationApi.cronList();
                  setCronTasks(updated);
                }
              }}
              style={{ background: "none", border: "1px solid var(--border-default)", borderRadius: 6, color: "var(--text-muted)", cursor: "pointer", padding: "2px 7px", fontSize: 11 }}
              onMouseEnter={e => { (e.currentTarget as HTMLButtonElement).style.borderColor = "var(--danger)"; (e.currentTarget as HTMLButtonElement).style.color = "var(--danger)"; }}
              onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.borderColor = "var(--border-default)"; (e.currentTarget as HTMLButtonElement).style.color = "var(--text-muted)"; }}
            >
              🗑
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
