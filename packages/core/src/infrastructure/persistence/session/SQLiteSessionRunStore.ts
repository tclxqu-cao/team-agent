import type { AgentEvent } from "../../../domain/agent/entities.js";
import type { RunResult } from "../../../domain/agent/run-result.js";
import type { Message } from "../../../domain/model/entities.js";
import type { Session } from "../../../domain/session/entities.js";
import { CUSTOMER_AGENT_ACTIVE_RUN_KEY, type CustomerAgentRunMarker } from "../../../domain/session/CustomerAgentRunMarker.js";
import { getDatabase } from "../sqlite/SQLiteDatabase.js";

export class SQLiteSessionRunStore {
  constructor(private readonly baseDir: string) {}

  commitPartialFinal(
    sessionId: string,
    marker: CustomerAgentRunMarker,
    event: Extract<AgentEvent, { type: "done" }>,
  ): void {
    if (!event.result || !event.finalText.trim() || /^(aborted|cancelled|interrupted)$/i.test(event.finalText.trim())) return;
    const database = getDatabase(this.baseDir).db;
    database.transaction(() => {
      const rows = database.prepare("SELECT id, role, content, tool_calls, presentation FROM messages WHERE session_id = ? ORDER BY id ASC").all(sessionId) as Array<{
        id: number; role: string; content: string; tool_calls: string; presentation: string | null;
      }>;
      const userIndex = marker.messageStart ?? rows.map((row) => row.role).lastIndexOf("user");
      if (userIndex < 0 || rows[userIndex]?.role !== "user") return;
      const answer = rows.slice(marker.fragmentMessageStart ?? userIndex + 1).reverse()
        .find((row) => row.role === "assistant" && !JSON.parse(row.tool_calls || "[]").length);
      if (answer && !event.finalText.startsWith(answer.content)) return;
      if (answer) {
        const presentation = { ...(answer.presentation ? JSON.parse(answer.presentation) : {}), runResult: event.result };
        database.prepare("UPDATE messages SET content = ?, presentation = ? WHERE id = ?").run(event.finalText, JSON.stringify(presentation), answer.id);
      } else {
        database.prepare("INSERT INTO messages (session_id, role, content, tool_calls, presentation, timestamp) VALUES (?, 'assistant', ?, '[]', ?, ?)")
          .run(sessionId, event.finalText, JSON.stringify({ runResult: event.result }), Date.now());
      }
      for (const row of rows.slice(userIndex)) {
        if (row.id === answer?.id || !row.presentation) continue;
        const presentation = JSON.parse(row.presentation);
        if (presentation.runResult?.runId !== marker.runId) continue;
        delete presentation.runResult;
        database.prepare("UPDATE messages SET presentation = ? WHERE id = ?").run(JSON.stringify(presentation), row.id);
      }
    })();
  }

  appendMessagesAndUpdate(
    sessionId: string,
    messages: Message[],
    update: Pick<Partial<Session>, "status" | "metadata">,
    userResult?: { result: RunResult; messageIndex?: number },
  ): void {
    const database = getDatabase(this.baseDir).db;
    const insert = database.prepare(
      "INSERT INTO messages (session_id, role, content, tool_calls, tool_call_id, name, is_error, presentation, timestamp) VALUES (?,?,?,?,?,?,?,?,?)",
    );
    const transaction = database.transaction(() => {
      const row = database.prepare("SELECT status, metadata FROM sessions WHERE id = ?").get(sessionId) as
        | { status: Session["status"]; metadata: string }
        | undefined;
      if (!row) throw new Error(`Session not found: ${sessionId}`);

      const timestamp = Date.now();
      messages.forEach((message, index) => {
        insert.run(
          sessionId,
          message.role,
          message.content ?? "",
          JSON.stringify(message.toolCalls ?? []),
          message.toolCallId ?? null,
          message.name ?? null,
          message.isError === true ? 1 : 0,
          message.presentation ? JSON.stringify(message.presentation) : null,
          timestamp + index,
        );
      });
      if (userResult) {
        const rows = database.prepare("SELECT id, role, content, tool_calls, presentation FROM messages WHERE session_id = ? ORDER BY id ASC").all(sessionId) as Array<{ id: number; role: string; content: string; tool_calls: string; presentation: string | null }>;
        const userIndex = userResult.messageIndex ?? rows.map((message) => message.role).lastIndexOf("user");
        const user = rows[userIndex];
        if (user?.role === "user") {
          const owner = rows.slice(userIndex + 1).reverse().find((message) => message.role === "assistant"
            && message.content.trim() && !JSON.parse(message.tool_calls || "[]").length
            && (!message.presentation || JSON.parse(message.presentation).agentMessagePhase !== "commentary")) ?? user;
          database.prepare("UPDATE messages SET presentation = ? WHERE id = ?").run(
            JSON.stringify({ ...(owner.presentation ? JSON.parse(owner.presentation) : {}), runResult: userResult.result }), owner.id,
          );
        }
      }
      const latestMetadata = JSON.parse(row.metadata);
      if (update.metadata) {
        if (CUSTOMER_AGENT_ACTIVE_RUN_KEY in update.metadata) latestMetadata[CUSTOMER_AGENT_ACTIVE_RUN_KEY] = update.metadata[CUSTOMER_AGENT_ACTIVE_RUN_KEY];
        else delete latestMetadata[CUSTOMER_AGENT_ACTIVE_RUN_KEY];
        for (const key of ["lastRunResult", "supervisionStoppedAt"]) {
          if (key in update.metadata) latestMetadata[key] = update.metadata[key];
        }
      }
      database.prepare("UPDATE sessions SET status = ?, updated = ?, metadata = ? WHERE id = ?").run(
        update.status ?? row.status,
        new Date().toISOString(),
        JSON.stringify(latestMetadata),
        sessionId,
      );
    });
    transaction();
  }
}
