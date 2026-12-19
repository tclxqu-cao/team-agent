export type SettingKind = "model" | "mcp" | "skill" | "agent" | "lsp";
export type SyncRequest =
  | { action: "history"; current?: SettingKind }
  | { action: "list"; kind: SettingKind }
  | { action: "import"; kind: SettingKind; target: string; id: string }
  | { action: "preview"; kind: SettingKind; id: string }
  | { action: "sync"; kind: SettingKind; id: string; targets: string[]; revision: string };
export interface SyncItem {
  id: string;
  name: string;
  target: string;
  kind: SettingKind;
  note?: string;
  disabled?: boolean;
  time?: string;
  status?: "synced" | "changed" | "failed";
}
export interface ConfiguredModel {
  id: string;
  name?: string;
  providerID?: string;
  configuredDefault?: boolean;
}
export interface ModelFileCatalog {
  models: ConfiguredModel[];
  readError?: boolean;
}
export type ModelFiles = Partial<Record<import("@agent/core").NativeAgentType, ModelFileCatalog>>;
export interface SyncResponse { items: SyncItem[]; revision?: string; modelFiles?: ModelFiles }
