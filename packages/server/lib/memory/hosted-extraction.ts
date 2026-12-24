import { join } from "node:path";
import { configuredExtractionQueue, configuredMemoryService, selectedMemoryDecision, type ExtractionQueue } from "@agent/memory-providers";
import { SQLiteMemoryStore, SQLiteSessionStore, type MemoryScopeRef, type ToolCall } from "@agent/core";
import { isPersonalAgentSessionId } from "@agent/shared/contracts/personal-agent";
import { serverLogger } from "../host/global-logger";
import { getServerBaseDir } from "../host/server-data-dir";
import { personalAgentBotForSession, readPersonalAgentProfile } from "../personal-agent/personal-agent-store";

const queues = new Map<string, ExtractionQueue>();

export function hostedMemoryExtraction(baseDir = getServerBaseDir()): ExtractionQueue | undefined {
  const running = queues.get(baseDir);
  if (running) return running;
  const queue = configuredExtractionQueue(join(baseDir, ".agent-data", "memory", "hosted-ca-jobs"), async source => {
    if (isPersonalAgentSessionId(source.sessionId)) {
      const botId = personalAgentBotForSession(source.sessionId);
      if (readPersonalAgentProfile(botId).memoryEnabled === false) return null;
    }
    const session = await new SQLiteSessionStore(baseDir).get(source.sessionId);
    if (!session || source.start === undefined || source.end === undefined || session.messages.length < source.end) return null;
    const questions = new Map<string, ToolCall>();
    return session.messages.slice(source.start, source.end).flatMap(message => {
      if (message.role === "assistant") {
        for (const call of message.toolCalls ?? []) {
          if (call.name === "ask_user") questions.set(call.id, call);
        }
      }
      if (message.role === "user" || message.role === "assistant") {
        return message.content.trim() ? [{ role: message.role, content: message.content }] : [];
      }
      const question = message.toolCallId && questions.get(message.toolCallId);
      const prefix = "User answered: ";
      if (!question || message.isError || !message.content.startsWith(prefix)) return [];
      const { question: prompt, options, fields } = question.arguments;
      const choice = selectedMemoryDecision(prompt, options, fields, message.content.slice(prefix.length));
      return choice ? [choice] : [];
    });
  }, () => serverLogger().warn("Hosted memory extraction will retry"), () => configuredMemoryService(new SQLiteMemoryStore(baseDir)));
  if (queue) { queues.set(baseDir, queue); queue.start(); }
  return queue;
}

export async function enqueueHostedMemory(
  store: Pick<SQLiteSessionStore, "get">,
  baseDir: string,
  sessionId: string,
  runId: string,
  start: number,
  scope: MemoryScopeRef,
): Promise<void> {
  const queue = hostedMemoryExtraction(baseDir);
  if (!queue) return;
  const session = await store.get(sessionId);
  if (session) await queue.enqueue({ sessionId, runId, start, end: session.messages.length }, scope);
}
