import type { CSSProperties } from "react";
import type { ModelQuota } from "../../../contracts/model-quota";
import "../../styles/model-quota.css";

const statusText = {
  restricted: "当前密钥无额度读取权限",
  routing: "路由组按实际账户使用额度",
  unsupported: "暂无可查询额度",
  unavailable: "暂时无法读取额度",
};
const timeFormat = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const percentFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

export function modelQuotaSummary(reading: ModelQuota | undefined, loading: boolean, failed: boolean): string {
  if (!reading) return loading ? "正在读取额度…" : failed ? statusText.unavailable : statusText.unsupported;
  if (reading.status !== "ready") return statusText[reading.status];
  if (reading.sources.length > 1) return `${reading.sources.length} 个额度来源${failed ? "（上次读数）" : ""}`;
  const source = reading.sources[0];
  if (!source) return statusText.unsupported;
  const details = source.metrics.map(metric => `${metric.label} ${metric.value}`).join(" · ");
  return source.status === "stale" || failed ? `${details}（上次读数）` : details;
}

export function ModelQuotaDetails({ reading, loading, failed, charts = false }: {
  reading?: ModelQuota;
  loading: boolean;
  failed: boolean;
  charts?: boolean;
}) {
  if (!reading || !reading.sources.length) return <div className="model-quota-status">{modelQuotaSummary(reading, loading, failed)}</div>;

  return <div className="model-quota-sources">
    {reading.sources.map((source, index) => <div className="model-quota-source" key={`${source.name}-${index}`}>
      <span className="model-quota-source-name">{source.name}</span>
      {source.metrics.map((metric, index) => {
        const remaining = metric.remainingPercent;
        const chart = charts && remaining !== undefined && remaining >= 0 && remaining <= 100;
        return <div className="model-quota-metric" key={`${metric.label}-${index}`}>
          {chart && <div className="model-quota-ring" role="img" aria-label={`${metric.label}剩余 ${percentFormat.format(remaining)}%`}
            style={{ "--quota-remaining": `${remaining}%` } as CSSProperties}>
            <span aria-hidden="true">{remaining > 0 && remaining < 0.1 ? "<0.1" : percentFormat.format(remaining)}%</span>
          </div>}
          <div className="model-quota-metric-text">
            <span>{metric.label}</span>
            <strong>{metric.value}</strong>
            {metric.resetsAt && <small>重置 {timeFormat.format(new Date(metric.resetsAt))}</small>}
          </div>
        </div>;
      })}
      {source.status === "stale" || (failed && source.metrics.length > 0)
        ? <small>显示上次读数</small>
        : source.status !== "ready" && <small>{statusText[source.status]}</small>}
      {source.readAt && <small>读取于 {timeFormat.format(new Date(source.readAt))}</small>}
    </div>)}
  </div>;
}
