// ── Settings Domain ──

import type { ReasoningEffort } from "../model/entities.js";

export interface ModelBalanceQuery {
  path: string;
  field: string;
  unit?: string;
  divisor?: number;
}

export interface TaskNotificationPreferences {
  approvalEnabled?: boolean;
  todoEnabled?: boolean;
  completionEnabled: boolean;
  soundEnabled: boolean;
  notifyWhileForeground: boolean;
}

export interface ModelProfile {
  id: string;
  /** Human-readable nickname, e.g. "GPT-4o" */
  name: string;
  provider: string;      // "anthropic" | "openai" | "deepseek" | "aihub" | "magpie"
  modelId: string;
  apiKey: string;
  baseUrl: string;
  /** Per-request output ceiling. Undefined preserves the legacy context-based heuristic. */
  maxOutputTokens?: number;
  /** Whole-request deadline in seconds. Undefined preserves the provider default. */
  requestTimeoutSeconds?: number;
  /** Magpie models selected through the same gateway configuration. */
  magpieConnectionId?: string;
  /** Context size advertised by the model catalog, in tokens. */
  contextWindowTokens?: number;
  /** Optional read-only balance endpoint on the configured API origin. */
  balanceQuery?: ModelBalanceQuery | null;
}

export interface SettingsData {
  /** Flat active-model fields kept for backward compatibility */
  modelProvider: string;
  modelId: string;
  apiKey: string;
  baseUrl: string;
  maxIterations: number;
  /** Context window size in K tokens (e.g. 100 = 100 000 tokens). Default 100. */
  contextWindow: number;
  workingDirectory: string;
  isConfigured: boolean;
  /** Multi-provider profiles list */
  profiles: ModelProfile[];
  /** ID of the currently active profile (empty string = use flat fields) */
  activeProfileId: string;
  /** Reasoning intensity for main-loop requests. Default "off" = provider default behavior. */
  reasoningEffort?: ReasoningEffort;
  /** Host-level completion notification preferences. */
  taskNotifications?: TaskNotificationPreferences;
  /** Whether a new session should create an isolated Git worktree by default. */
  autoCreateWorktree?: boolean;
}

export interface ISettingsStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  getAll(): SettingsData;
  saveAll(settings: SettingsData): void;
  delete(key: string): void;
}
