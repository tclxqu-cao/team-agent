import type { CaSessionSummary } from "../../domain/session/summary.js";
export type { CaSessionSummary } from "../../domain/session/summary.js";
export type { CaModelSettings, CaRunRequest } from "../../domain/run/input.js";

export const CA_PROTOCOL_VERSION = 1;

export interface CaEvent {
  type: string;
  [key: string]: unknown;
}

export interface CaRunEvent {
  sequence: number;
  event: CaEvent;
}

export interface CaSession extends CaSessionSummary {
  messages: Array<{ role: string; content: string; [key: string]: unknown }>;
  events: CaEvent[];
  history?: Record<string, unknown>;
}

export interface CaHistoryQuery {
  limit?: number;
  before?: string;
  after?: string;
  anchor?: string;
  revision?: string;
  view?: "core" | "trace";
  turnId?: string;
}
