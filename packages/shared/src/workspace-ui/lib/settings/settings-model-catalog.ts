import { NATIVE_AGENT_TYPES, type NativeAgentType } from "@agent/core/browser";
import type { RuntimeModelInfo } from "../../../contracts/agent-api";
import type { ConfiguredModel } from "../../../contracts/native-settings";
import { nativeModelKey } from "../composer/native-agent-run-prefs";
import { nativeModelCatalogScope, requestNativeModelCatalog, type NativeModelCatalogState } from "./use-native-model-catalog";

export function loadSettingsCatalogs(
  getModels: Parameters<typeof requestNativeModelCatalog>[2],
  update: (type: NativeAgentType, state: NativeModelCatalogState) => void,
) {
  const cancel = NATIVE_AGENT_TYPES.map(type => requestNativeModelCatalog(
    nativeModelCatalogScope(type, null), type, getModels, state => update(type, state),
  ));
  return () => cancel.forEach(stop => stop());
}

export interface ModelRow {
  id: string;
  label: string;
  provider?: string;
  runtime: boolean;
  current?: boolean;
  configuredDefault?: boolean;
}

/** A slash can be part of a model ID. Match exact keys before considering a
 * providerless default, and never guess between two providers of the same ID. */
export function mergeModelRows(runtime: RuntimeModelInfo[], configured: ConfiguredModel[]): ModelRow[] {
  const rows = new Map<string, ModelRow>();
  for (const model of runtime) {
    const id = nativeModelKey(model);
    rows.set(id, { id, label: model.displayName || model.id,
      provider: model.providerDisplayName || model.providerID, current: model.current, runtime: true });
  }
  for (const model of configured) {
    let id = nativeModelKey(model);
    if (!rows.has(id) && !model.providerID) {
      const matches = runtime.filter(m => m.id === model.id);
      if (matches.length === 1) id = nativeModelKey(matches[0]);
    }
    const existing = rows.get(id);
    if (existing) {
      if (model.configuredDefault) existing.configuredDefault = true;
      if (model.name && !existing.runtime) existing.label = model.name;
    } else {
      rows.set(id, { id, label: model.name || model.id, provider: model.providerID, runtime: false,
        configuredDefault: model.configuredDefault });
    }
  }
  return Array.from(rows.values());
}
