import type { ModelQuota } from "../../../../contracts/model-quota";
import "../../../styles/model-quota.css";

const statusText = {
  restricted: "当前密钥无额度读取权限",
  routing: "路由组按实际账户使用额度",
  unsupported: "暂无可查询额度",
  unavailable: "暂时无法读取额度",
};
export function modelQuotaSummary(reading: ModelQuota | undefined, loading: boolean, failed: boolean): string {
  if (!reading) return loading ? "正在读取额度…" : failed ? statusText.unavailable : statusText.unsupported;
  if (reading.status !== "ready") return statusText[reading.status];
  if (reading.sources.length > 1) return `${reading.sources.length} 个额度来源${failed ? "（上次读数）" : ""}`;
  const source = reading.sources[0];
  if (!source) return statusText.unsupported;
  const details = source.metrics.map(metric => `${metric.label} ${metric.value}`).join(" · ");
  return source.status === "stale" || failed ? `${details}（上次读数）` : details;
}
