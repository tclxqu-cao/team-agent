import { estimateTextTokens, isIndexedUserMessage, toolResultsByMessage, truncateToTokenBudget, type Message } from "@agent/core";

export interface ConversationTurn {
  ordinal: number;
  request: string;
  replies: string[];
  files: string[];
}

/** Never infer a successful write from edit arguments, file reads or shell commands. */
function confirmedPaths(tool: string, receipt: string) {
  if (tool === "write_file") return [receipt.match(/^File written: (.+)$/)?.[1]];
  if (tool === "str_replace") return [receipt.match(/^Replaced in (.+) \(\d+ lines? .*\)$/)?.[1]];
  if (tool === "apply_patch" && receipt.startsWith("Applied patch to:\n")) {
    return receipt.split("\n\nErrors:")[0].split("\n").map(line => line.match(/^(.+) \(\d+ hunks?\)$/)?.[1]);
  }
  return [];
}

/** Use the same one-based question numbers as AgentRoam's session navigator. */
export function conversationTurns(messages: readonly Message[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  let turn: ConversationTurn | undefined;
  const results = toolResultsByMessage(messages);
  for (const message of messages) {
    if (isIndexedUserMessage(message)) {
      turn = { ordinal: turns.length + 1, request: message.content, replies: [], files: [] };
      turns.push(turn);
    } else if (turn && message.role === "assistant") {
      if (!message.toolCalls?.length && message.content.trim() && !message.presentation?.question) {
        turn.replies.push(message.content);
      }
      for (const call of message.toolCalls ?? []) {
        const result = results.get(message)?.get(call.id);
        if (!result || result.isError) continue;
        const paths = call.fileChanges?.map(file => file.path) ?? confirmedPaths(call.name, result.content);
        for (const path of paths) if (path && !turn.files.includes(path)) turn.files.push(path);
      }
    }
  }
  return turns;
}

/** Keep the first request and the latest corrections, independently of summary quality. */
export function compactionSources(turns: ConversationTurn[], tail: Message[], contextWindow: number) {
  let end = turns.length;
  for (let i = tail.length - 1; i >= 0 && end > 0; i--) {
    if (tail[i].role === "user" && tail[i].content === turns[end - 1].request) end--;
  }
  const earlier = turns.slice(0, end);
  const selected = earlier.length <= 8 ? earlier : [earlier[0], ...earlier.slice(-7)];
  const budget = Math.min(2400, Math.floor(contextWindow / 20));
  let remaining = budget;
  const quotes = selected.map(({ ordinal, request }, i) => {
    const allowance = i === 0 && selected.length > 1 ? Math.floor(budget / 2)
      : Math.floor(remaining / (selected.length - i));
    const excerpt = truncateToTokenBudget(request, allowance);
    remaining -= estimateTextTokens(excerpt);
    return "[Q" + ordinal + "] User: " + JSON.stringify(excerpt);
  });
  const lastReport = [...earlier].reverse().find(turn => turn.replies.length > 0);
  if (lastReport && !tail.some(message => message.role === "assistant" && message.content === lastReport.replies.at(-1))) {
    const report = truncateToTokenBudget(lastReport.replies.at(-1)!, Math.min(600, Math.floor(contextWindow / 80)));
    quotes.push("[Q" + lastReport.ordinal + "] Assistant report (unverified): " + JSON.stringify(report));
  }
  const files = [...new Set(earlier.flatMap(turn => turn.files))];
  return {
    ordinals: selected.map(turn => turn.ordinal),
    quotes: quotes.join("\n"),
    files: truncateToTokenBudget(files.join("\n"), Math.min(800, Math.floor(contextWindow / 50))),
  };
}
