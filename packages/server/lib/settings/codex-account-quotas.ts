import { readCodexAccountRateLimits } from "@agent/native-runtime";
import { z } from "zod";
import type { ModelQuota, ModelQuotaMetric } from "@agent/shared/contracts/model-quota";
import { getNativeRuntimeService } from "../native-runtime/native-runtime-service";

const windowSchema = z.object({
  usedPercent: z.number().finite().nonnegative(),
  windowDurationMins: z.number().int().positive().nullish(),
  resetsAt: z.number().finite().positive().nullish(),
});
const creditsSchema = z.object({
  unlimited: z.boolean(),
  balance: z.string().regex(/^\d+(?:\.\d+)?$/).nullish(),
});
const bucketSchema = z.object({
  limitId: z.string().nullish(),
  limitName: z.string().nullish(),
  primary: z.unknown(),
  secondary: z.unknown(),
  credits: z.unknown(),
});
const limitsSchema = z.object({
  rateLimits: z.unknown(),
  rateLimitsByLimitId: z.record(z.unknown()).nullish(),
});

const percentFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

function quotaWindow(label: string, raw: unknown): ModelQuotaMetric[] {
  const parsed = windowSchema.safeParse(raw);
  if (!parsed.success) return [];
  const { usedPercent, windowDurationMins, resetsAt } = parsed.data;
  const minutes = windowDurationMins;
  const remainingPercent = Math.max(0, 100 - usedPercent);
  const reset = resetsAt ? new Date(resetsAt * 1_000) : undefined;
  const duration = minutes && (minutes % 1440 === 0 ? `${minutes / 1440} 天`
    : minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`);
  return [{
    label: duration ? `${duration}窗口` : label,
    value: `${remainingPercent > 0 && remainingPercent < 0.1 ? "不足 0.1" : percentFormat.format(remainingPercent)}% 剩余`,
    remainingPercent,
    resetsAt: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : undefined,
  }];
}

export function formatCodexAccountQuotas(raw: unknown, readAt: string): ModelQuota {
  const parsed = limitsSchema.safeParse(raw);
  if (!parsed.success) return { status: "unavailable", sources: [] };
  const toSource = (id: string, data: unknown): ModelQuota["sources"] => {
    const bucket = bucketSchema.safeParse(data);
    if (!bucket.success) return [];
    const { limitId, limitName, primary, secondary, credits } = bucket.data;
    const metrics = [...quotaWindow("主要窗口", primary), ...quotaWindow("次要窗口", secondary)];
    const balance = creditsSchema.safeParse(credits);
    if (balance.success && (balance.data.unlimited || balance.data.balance != null)) {
      metrics.push({ label: "剩余积分", value: balance.data.unlimited ? "不限" : (balance.data.balance ?? "") });
    }
    const name = limitName?.trim() || limitId?.trim() || id;
    return metrics.length ? [{ name: name === "codex" ? "Codex 用量" : name, status: "ready", metrics, readAt }] : [];
  };
  const sources = Object.entries(parsed.data.rateLimitsByLimitId ?? {}).flatMap(([id, data]) => toSource(id, data));
  if (!sources.length) sources.push(...toSource("codex", parsed.data.rateLimits));
  return { status: sources.length ? "ready" : "unsupported", sources };
}

let pending: Promise<ModelQuota> | undefined;

export function readCodexAccountQuotas(): Promise<ModelQuota> {
  pending ??= Promise.resolve().then(() => getNativeRuntimeService().health()).then<ModelQuota>(async runtimes => {
    const codex = runtimes.find(runtime => runtime.agentType === "codex");
    if (!codex?.available) return { status: "unavailable", sources: [] };
    return formatCodexAccountQuotas(await readCodexAccountRateLimits(codex), new Date().toISOString());
  }).catch((): ModelQuota => ({ status: "unavailable", sources: [] }))
    .finally(() => { pending = undefined; });
  return pending;
}
