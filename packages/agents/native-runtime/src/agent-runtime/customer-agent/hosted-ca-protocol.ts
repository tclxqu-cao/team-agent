import { encodeUnifiedSessionId } from "../session/session-id.js";
import { RuntimeSessionError, type RuntimeQuestionAnswer, type RuntimeRunOptions, type UnifiedSessionDetail } from "../types.js";
import type { AgentEvent } from "@agent/core";

const HOSTED_PREFIX = "hosted-ca";
const SCOPE_PATTERN = /^[a-f0-9]{32}$/;

export function hostedCaBrokerId(scope: string, sessionId: string): string {
  return encodeUnifiedSessionId("customer-agent", `${HOSTED_PREFIX}:${scope}:${sessionId}`);
}

export function parseHostedCaId(id: string): { scope: string; sessionId: string } | null {
  const match = /^hosted-ca:([a-f0-9]{32}):(.+)$/.exec(id);
  return match ? { scope: match[1]!, sessionId: match[2]! } : null;
}

export function isHostedCaScope(value: unknown): value is string {
  return typeof value === "string" && SCOPE_PATTERN.test(value);
}

export type HostedCaRequest =
  | { method: "session"; sessionId: string; summary: boolean }
  | { method: "run"; sessionId: string; input: string; images?: string[]; agentIds?: string[]; options: RuntimeRunOptions }
  | { method: "abort"; sessionId: string }
  | { method: "steer"; sessionId: string; input: string }
  | { method: "answer"; questionId: string; answer: RuntimeQuestionAnswer };

export type HostedCaHandler = (
  request: HostedCaRequest,
  emit: (event: AgentEvent) => void,
  signal: AbortSignal,
) => Promise<UnifiedSessionDetail | boolean | void>;

export type HostedCaResponse =
  | { id: string; type: "event"; event: AgentEvent }
  | { id: string; type: "result"; result?: UnifiedSessionDetail | boolean | void }
  | { id: string; type: "error"; error: { message: string; code?: string } };

export function hostedCaUnavailable(): RuntimeSessionError {
  return new RuntimeSessionError("CA 会话宿主连接已断开，请重试", "RUNTIME_UNAVAILABLE");
}
