// ── Infrastructure Layer ──
// Concrete implementations of domain interfaces
export { compoundTileEncodingCost, compoundPngBytes, encodeCompoundTiles, decodeCompoundTiles } from './live-view/compound-video-wire.js';
export type { CompoundWireFormat, CompoundWireTile, BinaryCompoundTiles } from './live-view/compound-video-wire.js';

export { SQLiteDatabase, getDatabase } from './persistence/sqlite/SQLiteDatabase.js';
export { SQLiteSettingsStore } from './persistence/settings/SQLiteSettingsStore.js';
export { SQLiteSessionStore } from './persistence/session/SQLiteSessionStore.js';
export { SQLiteParallelSessionStore } from './persistence/session/SQLiteParallelSessionStore.js';
export { SQLiteMemoryStore } from './persistence/agent/SQLiteMemoryStore.js';
export { SQLiteMCPServerStore } from './persistence/tool/SQLiteMCPServerStore.js';
export { SQLiteSkillStore } from './persistence/tool/SQLiteSkillStore.js';
export { SQLitePluginStore } from './persistence/tool/SQLitePluginStore.js';
export { SQLiteUploadStore } from './persistence/workspace/SQLiteUploadStore.js';
export { SQLiteProjectStore } from './persistence/workspace/SQLiteProjectStore.js';
export { SQLiteThreadGoalStore } from './persistence/todo/SQLiteThreadGoalStore.js';
export { SQLiteAgentStore } from './persistence/agent/SQLiteAgentStore.js';
export { SQLiteLSPServerStore } from './persistence/tool/SQLiteLSPServerStore.js';
export { SQLiteRemoteToolStore } from './persistence/tool/SQLiteRemoteToolStore.js';
export { SQLiteEngineSwitchRepository } from './persistence/session/SQLiteEngineSwitchRepository.js';
export { SQLiteAuthStore } from './persistence/access/SQLiteAuthStore.js';
export { SQLiteAnonymousWebStore, type AnonymousWebPrincipal } from './persistence/access/SQLiteAnonymousWebStore.js';
export { SQLiteWebConsoleStore } from './persistence/settings/SQLiteWebConsoleStore.js';
export { SQLiteToolExecutionPolicyStore } from './persistence/tool/SQLiteToolExecutionPolicyStore.js';
export {
  HostPathError,
  HostPathPolicy,
  isPathInsideRoot,
  type HostDirectoryEntry,
  type HostPathErrorCode,
} from './HostPathPolicy.js';
export {
  DailyFileLogger,
  configureGlobalLogger,
  flushGlobal,
  getGlobalLogger,
  installGlobalLogging,
  logGlobal,
  resetGlobalLoggerForTests,
  type DailyFileLoggerOptions,
  type GlobalErrorHandlersHandle,
  type GlobalErrorHandlersOptions,
  type InstallGlobalLoggingOptions,
  type LogEntry,
  type LogLevel,
} from './logger/DailyFileLogger.js';
export { SQLiteSessionRunStore } from './persistence/session/SQLiteSessionRunStore.js';
