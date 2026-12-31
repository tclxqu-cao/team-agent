import { useEffect, useId, useState } from "react";
import { ChartNoAxesColumnIncreasing } from "lucide-react";
import type { ModelQuota } from "../../../../contracts/model-quota";
import { useModelQuotas } from "../../../lib/settings/use-model-quotas";
import { useSettingsStore } from "../../../stores/settingsStore";
import { modelQuotaSummary } from "./ModelQuota";

const percentFormat = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });
const refreshInterval = 5 * 60_000;

function quotaRows(id: string, name: string, quota?: ModelQuota) {
  return quota?.sources.flatMap((source, sourceIndex) => source.metrics.map((metric, index) => {
    const amount = metric.remainingPercent;
    const remaining = amount !== undefined && amount >= 0 && amount <= 100 ? amount : undefined;
    const label = `${name} ${metric.label.replace(/窗口$/, "")}`;
    const value = remaining === undefined ? metric.value : remaining > 0 && remaining < 0.1 ? "<0.1%" : percentFormat.format(remaining / 100);
    return { key: `${id}-${sourceIndex}-${index}`, source: source.name, label, value, remaining, stale: source.status === "stale" };
  })) ?? [];
}

function QuotaRows({ rows, showSource = false }: { rows: ReturnType<typeof quotaRows>; showSource?: boolean }) {
  return <ul>{rows.map(row => <li key={row.key} title={`${row.label} · ${row.source} · ${row.value}`}>
    <span className="sidebar-model-quotas__label">{showSource ? `${row.source} · ` : ""}{row.label}</span>
    {row.remaining !== undefined && <progress max={100} value={row.remaining}
      data-low={row.remaining <= 20} aria-label={`${row.label}剩余比例`} />}
    <span className="sidebar-model-quotas__value">{row.value}</span>
  </li>)}</ul>;
}

export default function SidebarModelQuotas({ active, full = false, id, deviceName }: {
  active: boolean;
  full?: boolean;
  id?: string;
  deviceName?: string;
}) {
  const workspaceProfiles = useSettingsStore(state => state.profiles);
  const workspaceSelectedId = useSettingsStore(state => state.activeProfileId);
  const [deviceSettings, setDeviceSettings] = useState<{ profiles: typeof workspaceProfiles; activeProfileId: string }>();
  const [deviceSettingsFailed, setDeviceSettingsFailed] = useState(false);
  useEffect(() => {
    if (!active || !full) return;
    let current = true;
    void window.agentApi.getSettings().then(settings => {
      if (current) setDeviceSettings({ profiles: settings.profiles ?? [], activeProfileId: settings.activeProfileId ?? "" });
    }).catch(() => { if (current) setDeviceSettingsFailed(true); });
    return () => { current = false; };
  }, [active, full]);
  const profiles = deviceSettings?.profiles ?? workspaceProfiles;
  const selectedId = deviceSettings?.activeProfileId ?? workspaceSelectedId;
  const { codex, reading, loading, failed, refresh } = useModelQuotas(profiles.map(profile => profile.id), active, true);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(refresh, refreshInterval);
    return () => window.clearInterval(timer);
  }, [active, refresh]);

  const codexRows = quotaRows("account-codex", "Codex", codex);
  const modelRows = profiles.flatMap(profile => quotaRows(profile.id, profile.name || profile.modelId, reading(profile.id)));
  const selectedRows = quotaRows(selectedId, profiles.find(profile => profile.id === selectedId)?.name
    || profiles.find(profile => profile.id === selectedId)?.modelId || "", reading(selectedId));
  const rows = [...codexRows, ...modelRows];
  const showingPrevious = rows.length > 0 && (failed || rows.some(row => row.stale));
  if (full) {
    const groups = [
      { id: "account-codex", name: "Codex", quota: codex },
      ...profiles.map(profile => ({ id: profile.id, name: profile.name || profile.modelId, quota: reading(profile.id) })),
    ];
    return <section id={id} className="sidebar-model-quotas sidebar-model-quotas--menu" aria-label="全部模型额度" tabIndex={0}>
      {deviceName && <p>{deviceName}</p>}
      {deviceSettingsFailed && <p role="status">暂时无法读取这台电脑的模型配置</p>}
      {showingPrevious && <p>部分额度为上次读数</p>}
      {groups.map(({ id: groupId, name, quota }) => {
        const entries = quotaRows(groupId, "", quota);
        return <div key={groupId} className="sidebar-model-quotas__group">
          <strong>{name}</strong>
          {entries.length ? <QuotaRows rows={entries} showSource={(quota?.sources.length ?? 0) > 1} />
            : <p>{modelQuotaSummary(quota, loading, failed)}</p>}
        </div>;
      })}
    </section>;
  }

  const priority = [...codexRows.slice(0, 2), ...selectedRows.slice(0, 1)];
  const compactRows = [...priority, ...rows.filter(row => !priority.some(item => item.key === row.key))].slice(0, 3);

  return <section className="sidebar-model-quotas" aria-label="模型剩余额度" tabIndex={rows.length > 3 ? 0 : undefined}>
    <div className="sidebar-model-quotas__header">
      <span>模型额度</span>
      {showingPrevious && <small>上次读数</small>}
    </div>
    {rows.length > 0 ? <QuotaRows rows={compactRows} />
      : <p>{loading ? "读取中…" : failed ? "暂时无法读取" : "暂无额度读数"}</p>}
    {rows.length > 3 && <div className="sidebar-model-quotas__expanded" aria-label="全部模型额度">
      <QuotaRows rows={rows} />
    </div>}
  </section>;
}

export function SidebarModelQuotaMenu({ deviceName }: { deviceName?: string }) {
  const id = useId();
  const [hovered, setHovered] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const open = hovered || expanded;
  return <div className="sidebar-account-quota"
    onPointerEnter={event => { if (event.pointerType === "mouse") setHovered(true); }}
    onPointerLeave={() => setHovered(false)}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setExpanded(false); }}>
    <button type="button" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setExpanded(value => !value)}>
      <ChartNoAxesColumnIncreasing size={15} aria-hidden="true" />模型额度
    </button>
    {open && <SidebarModelQuotas active full id={id} deviceName={deviceName} />}
  </div>;
}
