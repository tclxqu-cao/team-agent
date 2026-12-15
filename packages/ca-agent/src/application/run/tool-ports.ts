import type { ToolResult } from "@agent/core";

export interface ToolOutputLimiter {
  limit(sessionId: string, result: ToolResult): Promise<ToolResult>;
}

export interface BackgroundToolRun {
  takeResults(sessionId: string, signal: AbortSignal): ToolResult[];
  hasBackgroundWork(sessionId: string, signal: AbortSignal): boolean;
  hasNewResults(sessionId: string, signal: AbortSignal): boolean;
  closeRun(sessionId: string, signal: AbortSignal): Promise<void>;
}
