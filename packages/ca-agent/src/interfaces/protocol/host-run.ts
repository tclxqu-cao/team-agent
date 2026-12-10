import type {
  AgentEvent, ITool, MemoryScopeRef, Message, ReasoningEffort, SkillMeta, ToolExecutionPolicy, ToolResult,
} from "@agent/core";
import type { CaModelSettings } from "../../domain/run/input.js";

export type HostTool = Pick<ITool, "name" | "description" | "parameters" | "authorization" | "networkAccess"> & { late?: boolean };

export interface HostRun {
  sessionId: string;
  turnId?: string;
  input: string;
  images?: string[];
  attachments?: Array<{ name: string; mimeType: string; data?: string; localPath?: string }>;
  cwd: string;
  model?: CaModelSettings & { timeoutMs?: number };
  systemPrompt?: string;
  maxIterations?: number;
  maxTokens?: number;
  maxOutputTokens?: number;
  reasoningEffort?: ReasoningEffort;
  tools: HostTool[];
  enabledTools?: string[] | null;
  exactTools?: boolean;
  enabledSkills?: string[] | null;
  activatedSkills?: string[];
  skillsDirectory?: string;
  skillFiles: string[];
  skills: SkillMeta[];
  disabledSkills: string[];
  semanticSkillMatching?: boolean;
  toolExecutionPolicy?: ToolExecutionPolicy;
  readHistory: boolean;
  readMemory: boolean;
  /** Scopes this run may read. Omitted means every scope. */
  memoryScopes?: readonly MemoryScopeRef[];
  authorize: boolean;
  observe: boolean;
}

export interface HostPort {
  session: { input: null; output: { messages: Message[] } | null };
  append: { input: Message; output: null };
  memory: { input: { query: string; maxTokens?: number; scopes?: readonly MemoryScopeRef[] }; output: string };
  authorize: { input: { tool: string; args: Record<string, unknown> }; output: "allow" | "deny" | "cancel" };
  tool: { input: { name: string; args: Record<string, unknown> }; output: ToolResult };
  observe: { input: unknown; output: null };
}
export type HostOperation = keyof HostPort;
export type HostInvoke = { [K in HostOperation]: { type: "invoke"; id: number; operation: K; input: HostPort[K]["input"] } }[HostOperation];
export type HostRequest =
  | { type: "start"; run: HostRun }
  | { type: "reply"; id: number; value?: unknown; error?: string }
  | { type: "cancel" };
export type HostResponse = { type: "event"; event: AgentEvent } | HostInvoke;

const MAX_FRAME_BYTES = 24 * 1024 * 1024;

export function hostFrame(frame: HostRequest | HostResponse): string {
  const line = JSON.stringify(frame) + "\n";
  if (Buffer.byteLength(line) > MAX_FRAME_BYTES) throw new Error("CA host RPC frame exceeds the size limit");
  return line;
}

/** The half-open request body carries replies while CA streams events. */
export async function* hostFrames<T>(stream: AsyncIterable<Buffer>): AsyncGenerator<T> {
  let length = 0;
  let chunks: Buffer[] = [];
  for await (const chunk of stream) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline === -1 ? chunk.length : newline);
      length += part.length;
      if (length > MAX_FRAME_BYTES) throw new Error("CA host RPC frame exceeds the size limit");
      chunks.push(part);
      if (newline === -1) break;
      const line = Buffer.concat(chunks, length).toString("utf8");
      chunks = [];
      length = 0;
      start = newline + 1;
      yield JSON.parse(line) as T;
    }
  }
  if (length) throw new Error("CA host RPC stream ended in the middle of a frame");
}
