import { createContext, useContext } from "react";
import type { AgentApi } from "../../../../contracts/agent-api";
import { useSettingsStore } from "../../../stores/settingsStore";

export type SettingsScope = "device" | "cloud";

export interface SettingsTarget {
  label: string;
  shortLabel?: string;
  api?: AgentApi;
  remoteDevice?: boolean;
}

type SettingsScopeValue = {
  api: AgentApi;
  store: typeof useSettingsStore;
  cloud: boolean;
};

export const SettingsScopeContext = createContext<SettingsScopeValue | undefined>(undefined);

export function useSettingsScope(): SettingsScopeValue {
  return useContext(SettingsScopeContext) ?? {
    api: (typeof window !== "undefined" ? window.agentApi : undefined)!,
    store: useSettingsStore,
    cloud: false,
  };
}
