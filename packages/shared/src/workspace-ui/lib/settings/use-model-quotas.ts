import { useEffect, useState } from "react";
import type { ModelQuota, ModelQuotaReading } from "../../../contracts/model-quota";
import { useSettingsStore } from "../../stores/settingsStore";

interface QuotaResponse {
  scope: string;
  cycle: number;
  readings: Map<string, ModelQuotaReading>;
  codex?: ModelQuota;
  failed: boolean;
}

export function useModelQuotas(profileIds: string[], enabled = true, includeCodex = false) {
  const revision = useSettingsStore(state => state.revision);
  const idsKey = JSON.stringify([...new Set(profileIds)].sort());
  const scope = JSON.stringify([revision, idsKey, includeCodex]);
  const [refreshRequest, setRefreshRequest] = useState({ scope: "", cycle: 0 });
  const cycle = refreshRequest.scope === scope ? refreshRequest.cycle : 0;
  const [response, setResponse] = useState<QuotaResponse>();
  const shouldRead = enabled && (profileIds.length > 0 || includeCodex);

  useEffect(() => {
    if (!shouldRead) return;
    let current = true;
    const ids = JSON.parse(idsKey) as string[];
    void Promise.resolve().then(() => window.agentApi.getModelQuotas?.({ profileIds: ids, refresh: cycle > 0, includeCodex }))
      .then(result => {
        if (!result) throw new Error("额度接口不可用");
        if (current) setResponse({ scope, cycle, readings: new Map(result.readings.map(reading => [reading.profileId, reading])), codex: result.codex, failed: false });
      }).catch(() => {
        if (current) setResponse(previous => ({
          scope, cycle, readings: previous?.scope === scope ? previous.readings : new Map(),
          codex: previous?.scope === scope ? previous.codex : undefined, failed: true,
        }));
      });
    return () => { current = false; };
  }, [scope, idsKey, shouldRead, cycle, includeCodex]);

  const matching = response?.scope === scope ? response : undefined;
  return {
    reading: (profileId: string) => matching?.readings.get(profileId),
    codex: matching?.codex,
    loading: shouldRead && matching?.cycle !== cycle,
    failed: matching?.failed === true,
    refresh: () => setRefreshRequest(previous => ({ scope, cycle: previous.scope === scope ? previous.cycle + 1 : 1 })),
  };
}
