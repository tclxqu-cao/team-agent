import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { AgentApi } from "../../../contracts/agent-api";
import { ModelQuotaDetails } from "./ModelQuota";
import WorkspaceTabLoading from "../../../console/WorkspaceTabLoading";
import { useModelQuotas } from "../../lib/settings/use-model-quotas";
import { usePageActive } from "../../lib/connection/page-activity";
import { useUIStore } from "../../stores/uiStore";
import "../../styles/model-quotas-page.css";

type Settings = Awaited<ReturnType<AgentApi["getSettings"]>>;

export default function ModelQuotasPage({ visible = true }: { visible?: boolean }) {
  const pageActive = usePageActive();
  const active = visible && pageActive;
  const skin = useUIStore(state => state.skin);
  const [settings, setSettings] = useState<Settings>();
  const [settingsError, setSettingsError] = useState(false);
  const [reload, setReload] = useState(0);
  const [settingsPending, setSettingsPending] = useState(true);
  const profiles = settings?.profiles ?? [];
  const quotas = useModelQuotas(profiles.map(profile => profile.id), active && !settingsPending, true);

  useEffect(() => { document.documentElement.dataset.skin = skin; }, [skin]);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void window.agentApi.getSettings().then(result => {
      if (cancelled) return;
      setSettings(result);
      setSettingsError(false);
    }).catch(() => { if (!cancelled) setSettingsError(true); })
      .finally(() => { if (!cancelled) setSettingsPending(false); });
    return () => { cancelled = true; };
  }, [active, reload]);

  if (settingsPending || quotas.loading) return <WorkspaceTabLoading tab="model-quotas" />;

  return <main className="model-quotas-page">
    <div className="model-quotas-content">
      <header className="model-quotas-header">
        <div>
          <h1>模型额度</h1>
          {profiles.length > 0 && <p>圆环表示各额度窗口的剩余比例。多个模型可能共用同一份额度。</p>}
        </div>
        <button type="button" onClick={() => {
          setSettingsPending(true);
          setReload(value => value + 1);
          quotas.refresh();
        }}><RefreshCw size={16} aria-hidden="true" />刷新额度</button>
      </header>
      {settingsError && <p role="alert">暂时无法读取模型配置</p>}
      {settings && profiles.length === 0 && <p>在 CAAgent 的「模型提供商」中添加模型后，即可在这里查看额度。</p>}
      <div className="model-quotas-grid">
        <article className="model-quotas-card">
          <header><h2>Codex</h2></header>
          <p className="model-quotas-id">账号额度</p>
          <ModelQuotaDetails reading={quotas.codex} loading={false} failed={quotas.failed} charts />
        </article>
        {profiles.map(profile => <article className="model-quotas-card" key={profile.id}>
          <header>
            <h2>{profile.name || profile.modelId}</h2>
            {profile.id === settings?.activeProfileId && <span>使用中</span>}
          </header>
          {profile.name !== profile.modelId && <p className="model-quotas-id">{profile.modelId}</p>}
          <ModelQuotaDetails reading={quotas.reading(profile.id)} loading={false} failed={quotas.failed} charts />
        </article>)}
      </div>
    </div>
  </main>;
}
